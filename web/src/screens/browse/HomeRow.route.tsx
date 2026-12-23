import {useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {entryStartDisplay} from '../../platform/playback/subject';
import {useLocation, useParams, useSearch} from '@tanstack/react-router';
import {defaultI18n} from '@i18n';
import {fetchHomeRow, type HomeRow} from '@core/home.ts';
import {realArtworkUrl} from '@core/image-meta.ts';
import {hasHomeRowQueue, homeRowDefaultSort as bestMatch, homeRowPivot, homeRowSource} from '@core/home-row-browse.ts';
import {defineWebScreen} from '../../route-registry';
import {useProtectedWebScreenContext} from '../../route-registry-view';
import {router} from '../../router';
import {GridSkeleton} from '../../kit/states';
import {useLoadingClock} from '../detail/Loading';
import type {AmbientArtSource} from '../../kit/artwork';
import {useShellWidth} from '../../shell/viewport';
import {screenLifetime, type ScreenContext} from '../detail/context';
import {ScreenProblem} from '../detail/ScreenProblem';
import {useBrowseLease, type BrowseLease} from './useBrowseLease';
import type {LibraryBrowseBindings} from './Library';
import {HomeRowScreen} from './HomeRow';
import {useScreenAppearance} from './screen-preferences';
import {useCommittedLibraryScreenContext, type ProtectedLibraryScreen} from './screen-context';
import {parseHomeRowScreenSearch, type HomeRowScreenSearch} from './route-search';
import {addressCacheKey, addressedQuery, addressedQueryKey, addressedSearch, appliedSorts, type AddressedQuery} from './address-query';
import type {BrowseController, BrowseSource} from './controller';
import {useBrowseController} from './browse-cache';
import {queryKeys} from '@core/query/keys.ts';
import {entryPlayable} from '@core/library-content.ts';

const HOME_ROW_CACHE_LIMIT = 24;
const homeRowCache = new WeakMap<ScreenContext['queries'], Map<string, HomeRow>>();
function readCachedHomeRow(queries: ScreenContext['queries'], key: string): HomeRow | undefined {
  const entries = homeRowCache.get(queries);
  const cached = entries?.get(key);
  if (cached && entries) {entries.delete(key); entries.set(key, cached);}
  return cached;
}
function writeCachedHomeRow(queries: ScreenContext['queries'], key: string, row: HomeRow) {
  let entries = homeRowCache.get(queries);
  if (!entries) {entries = new Map(); homeRowCache.set(queries, entries);}
  entries.delete(key);
  entries.set(key, row);
  while (entries.size > HOME_ROW_CACHE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function LoadedHomeRow({captured, context, row}: {captured: ProtectedLibraryScreen; context: ScreenContext; row: HomeRow}) {
  const width = useShellWidth();
  // Frame 47's toolbar changes are this page's real state, so its own address carries
  // them: a reload, a share and Back from a title land on the same filtered grid. The
  // row's membership and the viewer's grant stay server-owned; only the toolbar's
  // scoped filters and order are read back from the route, and they pick the grid
  // from the viewer's cache: Back to a See all already seen draws it with no request.
  const rawSearch = useSearch({from: '/home/rows/$rowId'});
  const routed = useMemo(() => parseHomeRowScreenSearch(rawSearch), [rawSearch]);
  const [choice, setChoice] = useState<Readonly<{defaultView: 'grid' | 'list'; view: 'grid' | 'list'}>>();
  const [size, setSize] = useState<'small' | 'medium' | 'large'>('medium');
  const pathname = useLocation({select: location => location.pathname}), runtime = captured.binding.playback?.runtime;
  const owner = useBrowseLease(context, pathname, () => router.state.location.pathname === pathname, runtime);
  const build = addressedQuery(routed, bestMatch);
  const gridSource: BrowseSource = {libraryId: row.libraryId ?? '*', pivot: homeRowPivot, homeRowId: row.id,
    ...(build.predicates.length ? {predicates: build.predicates} : {}), sorts: build.sorts};
  // A test's or a guarded screen's API may have no raw reader; the grid then reads without one.
  const raw = useMemo(() => (context.api.requestRaw as typeof context.api.requestRaw | undefined)?.bind(context.api), [context]);
  const {controller} = useBrowseController(context.queries, queryKeys.homeRowBrowse(row.id, JSON.stringify([row.libraryId, addressCacheKey(routed)])), gridSource, raw);
  const presentation = {choice, setChoice, size, setSize};
  return owner && controller ? <CommittedHomeRow key={owner.id} captured={captured} context={context} row={row} owner={owner} controller={controller} routed={routed} presentation={presentation}/>
    : <GridSkeleton elapsedMs={0} window={{width, height: window.innerHeight, scrollTop: 0}} itemCount={1}/>;
}
function CommittedHomeRow({captured, context, row, owner, controller, routed, presentation}: {captured: ProtectedLibraryScreen; context: ScreenContext; row: HomeRow;
  owner: BrowseLease; controller: BrowseController; presentation: {choice?: Readonly<{defaultView: 'grid' | 'list'; view: 'grid' | 'list'}>; setChoice: (choice: Readonly<{defaultView: 'grid' | 'list'; view: 'grid' | 'list'}>) => void; size: 'small' | 'medium' | 'large'; setSize: (size: 'small' | 'medium' | 'large') => void}; routed: HomeRowScreenSearch}) {
  const appearance = useScreenAppearance(captured.context)!, width = useShellWidth();
  const route = useMemo(() => addressedQuery(routed, bestMatch), [routed]), routeKey = useMemo(() => addressedQueryKey(route), [route]);
  const {choice, setChoice, size, setSize} = presentation;
  const href = useLocation({select: location => location.href});
  const openingCurrent = () => owner.life.current() && router.state.location.href === href;
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const page = useSyncExternalStore(controller.collection.subscribe, controller.collection.getSnapshot, controller.collection.getSnapshot);
  // The controller's real applied state, in the same vocabulary as the address.
  const controllerQuery = useMemo<AddressedQuery | undefined>(() => { /* Preserve the original ownership/invalidation keys. */ void state.queryRevision;
    if (state.phase !== 'ready') return undefined;
    try {
      const sorts = controller.query().sort ?? [];
      return {predicates: state.predicates, sorts: appliedSorts(sorts.length ? sorts : bestMatch)};
    } catch {return undefined;}
  }, [state.phase, state.predicates, state.queryRevision, controller]);
  const controllerKey = controllerQuery && addressedQueryKey(controllerQuery);
  // Frame #seeall draws the page's own art as a three-image wash behind the header; the
  // sources are the titles actually on this page, so nothing is drawn before they arrive.
  const ambient = useMemo(() => {
    if (appearance.showBackdrops === false || !page.total) return undefined;
    const seen = new Set<string>(), sources: AmbientArtSource[] = [];
    for (const member of controller.collection.residentItems()) {
      const url = realArtworkUrl(member.entry, 'poster');
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const source = context.artwork.ambient(url, {group: 'home-row', order: sources.length});
      if (!source) continue;
      sources.push(source);
      if (sources.length === 3) break;
    }
    return sources;
  }, [controller, context.artwork, appearance.showBackdrops, page]);
  // The toolbar writes the page's own address (a replace), so Back from a title and a reload
  // restore the same scoped filters and order; the address picks the grid, whoever moved it.
  const latest = useRef({context});
  useLayoutEffect(() => {latest.current = {context};});
  useLayoutEffect(() => controller.routeQueries(query => {
    const {context} = latest.current;
    if (!owner.life.current() || !context.isCurrent()) return;
    void router.navigate({to: '/home/rows/$rowId', params: {rowId: row.id}, search: {...addressedSearch(query, bestMatch), libraryId: row.libraryId}, replace: true, resetScroll: false})
      .catch(error => {controller.dropAsked();if (owner.life.current() && context.isCurrent()) context.effects.reportError(error);});
  }), [controller, owner, row.id, row.libraryId]);
  const library = context.identity?.libraries.find(library => library.id === row.libraryId);
  const browse: LibraryBrowseBindings = {menuContext: context, controller: controller, library: {id: '*', name: row.title, kind: library?.kind ?? ''},
    pivot: controller.source.pivot, artwork: context.artwork,
    appearance: {view: appearance.libraryView, cardWidth: (width < 600 ? 103 : 170) * (size === 'small' ? .8 : size === 'large' ? 1.2 : 1), backdrops: appearance.showBackdrops, cardSize: size},
    preferences: appearance, libraryViewOverride: choice?.defaultView === appearance.libraryView ? choice.view : undefined,
    shape: row.artworkShape === 'square' ? 'square' : 'poster',
    onAppearanceChange: change => {if (!openingCurrent()) return;if (change.view) setChoice({defaultView: appearance.libraryView, view: change.view});if (change.cardSize) setSize(change.cardSize);},
    owner: context.identity?.viewer.role === 'owner', reducedMotion: appearance.reducedMotion,
    env: {t: defaultI18n.t, locale: defaultI18n.region.formatLocale}, reportError: context.effects.reportError,
    canSaveView: false, empty: undefined,
    // Frame #seeall draws one quick toggle and names the row's own order "Best match";
    // the scope chips take the viewer's library names ("TV Shows"), not the kind's generic name.
    ...(!controllerQuery || controllerQuery.sorts[0]?.field === bestMatch[0]?.field ? {sortLabel: defaultI18n.t('next.browse.bestMatch')} : {}), quickIds: ['unwatched'],
    scopeLabel: kind => context.identity?.libraries.find(library => library.kind === kind)?.name ?? kind,
    familyForEntry: entry => context.identity?.libraries.find(library => library.id === entry.libraryId)?.kind,
    scopeLibraries: context.identity?.libraries,
    selection: {actions: member => {
      const queryRevision = state.queryRevision, revision = state.revision;
      const current = () => openingCurrent() && controllerKey === routeKey && controller.getSnapshot().queryRevision === queryRevision
        && controller.getSnapshot().revision === revision && controller.contains(member.entry);
      return {onOpen: () => {if (current()) context.effects.openEntry(member.entry);},
        onPlay: member.entry.libraryId && entryPlayable(member.entry) ? () => {
          if (!current()) return;
          const entry = member.entry;
          void context.effects.play({libraryId: entry.libraryId!, itemId: entry.playback!.itemId, startSeconds: entry.playback!.startSeconds ?? 0, display: entryStartDisplay(entry)}, owner.life.signal(), current).catch(context.effects.reportError);
        } : undefined};
    }}};
  // Capture the rendered query and runtime now, never query a successor from a retained click.
  const playback = captured.binding.playback, queryRevision = state.queryRevision, revision = state.revision;
  const query = controllerQuery && controller.query();
  const play = playback && query && hasHomeRowQueue(row.id) && controllerKey === routeKey && state.phase === 'ready' && revision ? (shuffle: boolean) => {
    const current = () => openingCurrent() && controllerKey === routeKey && controller.getSnapshot().queryRevision === queryRevision
      && controller.getSnapshot().revision === revision;
    if (!current()) return;
    const command = new AbortController(), off = controller.subscribe(() => {if (!current()) command.abort();});
    void playback.runtime.playFromQueue({homeRow: homeRowSource(row.id, row.libraryId, query.query ? [query.query] : [], query.sort ?? [])},
      {signal: owner.life.signal(command.signal), isCurrent: current}, {shuffle})
      .catch(context.effects.reportError).finally(off);
  } : undefined;
  const backHome = () => {
    if (!openingCurrent() || !context.isCurrent()) return;
    // The drawn "‹ Home" leaves the way the viewer came. The router's history index
    // counts only entries this app pushed, so a tab that opened See all first has
    // nothing to return to and gets an explicit Home instead of leaving for unrelated
    // browser history.
    if (router.history.canGoBack()) router.history.back();
    else void router.navigate({to: '/'}).catch(error => {if (owner.life.current() && context.isCurrent()) context.effects.reportError(error);});
  };
  return <HomeRowScreen row={row} browse={browse} ambient={ambient} onBack={backHome}
    onPlay={play ? () => play(false) : undefined} onShuffle={play ? () => play(true) : undefined}/>;
}
function BoundHomeRow({captured, rowId, libraryId}: {captured: ProtectedLibraryScreen; rowId: string; libraryId?: string}) {
  const pathname = useLocation({select: location => location.pathname}), width = useShellWidth(), elapsed = useLoadingClock();
  const context = useCommittedLibraryScreenContext(captured, pathname, () => router.state.location.pathname === pathname);
  return context ? <ContextHomeRow captured={captured} rowId={rowId} libraryId={libraryId} context={context}/>
    : <GridSkeleton elapsedMs={elapsed} window={{width, height: window.innerHeight, scrollTop: 0}} itemCount={1}/>;
}
function ContextHomeRow({captured, rowId, libraryId, context}: {captured: ProtectedLibraryScreen; rowId: string; libraryId?: string; context: ScreenContext}) {
  const width = useShellWidth(), elapsed = useLoadingClock();
  const pathname = useLocation({select: location => location.pathname}), [attempt, setAttempt] = useState(0);
  const cacheKey = JSON.stringify([rowId, libraryId ?? '']);
  const cachedRow = attempt === 0 ? readCachedHomeRow(context.queries, cacheKey) : undefined;
  type Opening = Readonly<{context: ScreenContext; rowId: string; attempt: number; life: ReturnType<typeof screenLifetime>}>;
  const [snapshot, publish] = useState<Readonly<{opening: Opening; row?: HomeRow; failure?: unknown}>>();
  useLayoutEffect(() => {
    const life = screenLifetime(context), opening: Opening = {context, rowId, attempt, life};
    const current = () => life.current() && router.state.location.pathname === pathname;
    const hit = attempt === 0 ? readCachedHomeRow(context.queries, cacheKey) : undefined;
    if (hit) {publish({opening, row: hit}); return life.dispose;}
    publish({opening});
    void fetchHomeRow(life.api, rowId, {limit: 1, library: libraryId}, life.signal()).then(row => {
      const resolved = {...row, libraryId: libraryId ?? row.libraryId};
      writeCachedHomeRow(context.queries, cacheKey, resolved);
      if (current()) publish({opening, row: resolved});
    }).catch(failure => {if (current()) publish({opening, failure});});
    return life.dispose;
  }, [context, rowId, libraryId, attempt, pathname, cacheKey]);
  const offered = snapshot?.opening.context === context && snapshot.opening.rowId === rowId && snapshot.opening.attempt === attempt
    && snapshot.opening.life.current() ? snapshot : undefined;
  const row = offered?.row ?? cachedRow;
  return offered?.failure ? <ScreenProblem context={context} error={offered.failure} retry={() => {if (offered.opening.life.current()) setAttempt(value => value + 1);}}/>
    : row ? <LoadedHomeRow captured={captured} context={context} row={row}/>
      : <GridSkeleton elapsedMs={elapsed} window={{width, height: window.innerHeight, scrollTop: 0}} itemCount={1}/>;
}
function HomeRowRouteScreen() {
  const captured = useProtectedWebScreenContext(), {rowId} = useParams({from: '/home/rows/$rowId'});
  const {libraryId} = parseHomeRowScreenSearch(useSearch({from: '/home/rows/$rowId'}));
  return captured ? <BoundHomeRow key={JSON.stringify([rowId, libraryId])} captured={captured} rowId={rowId} libraryId={libraryId}/> : null;
}
export default defineWebScreen({id: 'homeRow', component: HomeRowRouteScreen, validateSearch: parseHomeRowScreenSearch});
