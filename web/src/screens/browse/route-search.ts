import {parseBrowseNode, type BrowseNode, type BrowseSortSelection} from '@core/browse.ts';
import type {ContentRoute, ContentView} from '@core/library-content.ts';
import {rebuiltContentViews} from '@core/library-content-rebuilt.ts';

const views: readonly ContentView[] = ['discover', 'browse', 'collections', 'categories', 'show', 'season', 'artist', 'album', 'book', 'collection', 'releases', 'songs', 'authors', 'series', 'author', 'book_series', 'disc'];
function invalid(): never {throw new Error('invalid-library-route');}
function text(value: unknown, max = 256): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value;
}
export type LibraryScreenSearch = Readonly<{view?: ContentView; entityId?: string; category?: string; pivot?: string; tab?: string; section?: 'mixes'; unmatched?: boolean; query?: BrowseNode; sort?: readonly BrowseSortSelection[]; q?: string}>;
export type HomeRowScreenSearch = Readonly<{libraryId?: string; query?: BrowseNode; sort?: readonly BrowseSortSelection[]}>;
export function parseHomeRowScreenSearch(raw: Record<string, unknown>): HomeRowScreenSearch {
  const libraryId = text(raw.libraryId);
  return {...queryAndSort(raw), ...(libraryId ? {libraryId} : {})};
}
/** A saved or shared view may arrive as one top-level conjunction. The toolbar chips and the
 * empty state name each condition, so the controller keeps those leaves apart; `{all: [...]}`
 * and the same conditions in the implicit conjunction build the identical query. */
export function browseConjunction(node: BrowseNode): readonly BrowseNode[] {
  return 'all' in node && node.all.length > 0 ? node.all : [node];
}
/** Both a library page and a Home row's See all own the toolbar's scoped filters and order. */
function queryAndSort(raw: Record<string, unknown>): {query?: BrowseNode; sort?: BrowseSortSelection[]} {
  const query = raw.query === undefined ? undefined : parseBrowseNode(raw.query);
  let sort: BrowseSortSelection[] | undefined;
  if (raw.sort !== undefined) {
    if (!Array.isArray(raw.sort) || raw.sort.length < 1 || raw.sort.length > 3) invalid();
    sort = raw.sort.map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) invalid();
      const field = text(row.field, 64);
      if (!field || row.direction !== 'asc' && row.direction !== 'desc' || row.seed !== undefined && (!Number.isSafeInteger(row.seed) || row.seed < 0)) invalid();
      return {field, direction: row.direction, ...(row.seed === undefined ? {} : {seed: row.seed})};
    });
  }
  return {...(query ? {query} : {}), ...(sort ? {sort} : {})};
}
/** A malformed owned predicate must not silently broaden the destination. */
export function parseLibraryScreenSearch(raw: Record<string, unknown>): LibraryScreenSearch {
  const view = raw.view === undefined ? undefined : views.find(view => view === raw.view);
  if (raw.view !== undefined && !view) invalid();
  const entityId = text(raw.entityId), category = text(raw.category), pivot = text(raw.pivot, 64), tab = text(raw.tab, 64), q = text(raw.q, 512);
  const {query, sort} = queryAndSort(raw);
  const unmatched = raw.unmatched === true || undefined;
  const section = raw.section === 'mixes' && view === 'discover' ? 'mixes' as const : undefined;
  return {...(view ? {view} : {}), ...(entityId ? {entityId} : {}), ...(category ? {category} : {}), ...(pivot ? {pivot} : {}), ...(tab ? {tab} : {}), ...(unmatched ? {unmatched: true} : {}),
    ...(section ? {section} : {}), ...(query ? {query} : {}), ...(sort ? {sort} : {}), ...(q ? {q} : {})};
}
/** The drawn tab an address opens. Two tabs can read one pivot (Shows and Recently aired), so the
 * address names the tab itself whenever it is not the first on its pivot (LB-2). */
type TabShape = Readonly<{id: string; pivot?: string; shows: string}>;
/** UX-17: any library that offers a Discover tab defaults to Discover on plain navigation,
 *  regardless of legacy server `defaultView` values; explicit tab/pivot/view deep links still win. */
export function defaultLibraryView<T extends TabShape>(tabs: readonly T[], serverDefault?: string): ContentView {
  if (tabs.some(tab => tab.id === 'discover')) return 'discover';
  const offered = serverDefault ? views.find(view => view === serverDefault) : undefined;
  return offered ?? (tabs[0]?.id === 'discover' ? 'discover' : 'browse');
}
export function selectedLibraryTab<T extends TabShape>(tabs: readonly T[], search: LibraryScreenSearch, defaultView: string): T | undefined {
  if (search.unmatched) return tabs.find(tab => tab.shows === 'unmatched');
  const named = search.tab ? tabs.find(tab => tab.id === search.tab && (!search.pivot || tab.pivot === search.pivot)) : undefined;
  return named ?? tabs.find(tab => search.pivot ? tab.pivot === search.pivot : tab.id === (search.view ?? defaultView)) ?? tabs[0];
}
/** The address of a browse tab: its pivot, and its id only when another tab reads that pivot first.
 * The tab's own opening order is its default, so the address carries no sort. */
export function libraryTabAddress<T extends TabShape>(tabs: readonly T[], tab: T): LibraryScreenSearch {
  return {view: tab.id === 'discover' ? 'discover' : 'browse', ...(tab.pivot ? {pivot: tab.pivot} : {}),
    ...(tab.pivot && tabs.find(other => other.pivot === tab.pivot) !== tab ? {tab: tab.id} : {})};
}
/** What a library page that is not a tab or a title's own page reads. A view the rebuilt server has no read for
 * (an old or typed address such as `?view=categories`) opens the library's Discover instead of failing. */
export function libraryContentRoute(libraryId: string, view: ContentView, search: Pick<LibraryScreenSearch, 'entityId' | 'category' | 'q'>): ContentRoute {
  if (!rebuiltContentViews.has(view)) return {libraryId, view: 'discover'};
  return {libraryId, view, ...(search.entityId ? {entityId: search.entityId} : {}), ...(search.category ? {category: search.category} : {}), ...(search.q ? {q: search.q} : {})};
}
