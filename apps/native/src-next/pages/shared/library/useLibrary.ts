import {shapeFor, type ShapeFamily} from '../../../../../../packages/client-core/src/presentation/card-shape';
import type {ComponentProps, ReactNode} from 'react';
import type {ViewProps} from 'react-native';
import {heroSpec} from '@portico/design';
import type {MusicMixesRow} from '../../../kit/music/MusicMixesRow';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import type {BrowseNode} from '../../../../../../packages/client-core/src/browse';
import type {ContentEntry} from '../../../../../../packages/client-core/src/library-content';
import {browseToolbarModel} from '../../../../../../packages/client-core/src/presentation/kit-model';
import {libraryTabs, type LibraryTabId} from '../../../../../../packages/client-core/src/presentation/library-tabs';
import {serverTextLabel} from '../../../../../../packages/client-core/src/presentation/server-text';
import {visibleLibraryCounts} from '../../../../../../packages/client-core/src/library-summary';
import {shareLinkActions} from '../../../screens/share/share-actions';
import {nativeLibraryCanSave, nativeLibraryEntryKey, type NativeLibrarySnapshot} from '../../../screens/library/model';
import {libraryAppliedFilters} from '../../../screens/library/applied-filters';
import {libraryAlphabetRail} from '../../../screens/library/jump';
import {createDestinationEntryFocus, nativeDestinationFocusIds} from '../../../screens/destinations/focus';
import {useTVPageBack} from '../../../screens/destinations/useTVPageBack';
import {useDestinationEntryFocus} from '../../../kit/focus/useDestinationEntryFocus';
import {TV_MINI_PLAYER_REGION, useFocusRegistry} from '../../../kit/focus';
import type {NativeShellRuntime} from '../../../shell/runtime';
import type {NativeLibraryFilterDraft} from '../../../screens/library/filters';
import type {HomeSeeAll} from '../../../../../../packages/client-core/src/home';
import type {NativeSavedViewDestination} from '../../../screens/saved/view-model';
import type {NativeLibraryScreenProps} from '../../../screens/library/types';
import type {PageStateProps} from '../../../kit/frames';
import type {StateViewProps} from '../../../kit/states';
import {tvFocusHeroCandidate} from '../../../kit/home/tv-focus-candidate';
import {tvFocusHeroSpec, useFocusAnchor, type WindowedGridHandle} from '../../../kit/layout';
import {usePullRefresh} from '../../../kit/states/usePullRefresh';
import {useFirstScanning} from './useFirstScanning';

export {nativeLibraryEntryKey};
export type LibraryProps = NativeLibraryScreenProps & {
  onSeeAll: (target: HomeSeeAll, title: string) => void;
  mixes?: (events: Pick<ComponentProps<typeof MusicMixesRow>, 'onReady' | 'onLayout'>) => ReactNode;
  /** The viewer's own playlists, for a music library's Playlists tab. They belong to the profile, not to a library, so
   * the library's own browse has no list to read for that tab. */
  playlists?: NativeLibraryPlaylists;
};
export type NativeLibraryPlaylists = Readonly<{
  /** Reads the same directory as Saved's Playlists tab; made when first shown. */
  source: () => NativeSavedViewDestination;
  /** Open Saved's own Playlists page. */
  openDirectory: () => void;
  openPlaylist: (id: string) => void;
}>;

const t = defaultI18n.t;
const subscribeEmpty = () => () => {};
const getEmpty = () => undefined;

export function browseFailure(view: StateViewProps): PageStateProps {
  return {icon: view.icon ?? 'i-warn', tone: view.tone, title: typeof view.title === 'string' ? view.title : t('next.states.pageFailed'),
    body: typeof view.body === 'string' ? view.body : undefined, primaryAction: view.primaryAction, secondaryAction: view.secondaryAction, help: view.help, testID: view.testID};
}

export function useLibrary(props: LibraryProps, tv = false) {
  const {activation, destination, directory, runtime, actions, shelfSelection, owner, firstScan} = props;
  const state = useSyncExternalStore(destination.subscribe, destination.getSnapshot);
  const active = useSyncExternalStore(activation.subscribe, activation.getSnapshot);
  const summaries = useSyncExternalStore(directory.subscribe, directory.getSnapshot);
  useSyncExternalStore(actions.menuState?.subscribe ?? subscribeEmpty, actions.menuState?.getSnapshot ?? getEmpty);
  useSyncExternalStore(shelfSelection?.subscribe ?? subscribeEmpty, shelfSelection?.getSnapshot ?? getEmpty);
  useEffect(() => {void destination.load().catch(runtime.reportError); void directory.load().catch(runtime.reportError);}, [destination, directory, runtime]);

  const [filters, setFilters] = useState<NativeLibraryFilterDraft>();
  const draft = useRef<NativeLibraryFilterDraft | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const closeFilters = useCallback(() => {draft.current?.dispose();}, []);
  useEffect(() => closeFilters, [closeFilters, destination, state.tab.id]);
  useEffect(() => {if (!active.visible) closeFilters();}, [active.visible, closeFilters]);
  const openFilters = useCallback(() => {
    closeFilters();
    const next = destination.createFilters();
    draft.current = next;
    setGeneration(value => value + 1);
    setFilters(next);
  }, [closeFilters, destination]);

  const artwork = summaries.libraries.find(library => library.id === state.library.id)?.summary.latestArtwork;
  const canSave = !!state.sort && nativeLibraryCanSave(state, {predicates: state.predicates, sort: state.sort});
  const save = useCallback(() => {
    if (state.sort && nativeLibraryCanSave(state, {predicates: state.predicates, sort: state.sort})) actions.saveView(destination, {predicates: state.predicates, sort: state.sort});
  }, [actions, destination, state]);
  const saveControl = useMemo(() => ({canSave, onSave: save}), [canSave, save]);
  const retrySummaries = useCallback(() => {void directory.load().catch(runtime.reportError);}, [directory, runtime]);
  const tabItems = useMemo(() => libraryTabs(state.library.kind).map(tab => ({value: tab.id, label: t(tab.label)})), [state.library.kind]);
  const playlistsPort = props.playlists;
  // On TV the tab shows the playlists in place (tabs open as focus moves along them); elsewhere it opens Saved's page.
  const playlists = tv && state.tab.shows === 'playlists' ? playlistsPort : undefined;
  const onTabChange = useCallback((id: string) => {
    if (!activation.getSnapshot().visible) return;
    if (!tv && id === 'playlists' && playlistsPort) {playlistsPort.openDirectory(); return;}
    void destination.load(id as LibraryTabId).catch(runtime.reportError);
  }, [activation, destination, playlistsPort, runtime, tv]);
  const tabs = useMemo(() => ({items: tabItems, value: state.tab.id, onValueChange: onTabChange}), [onTabChange, state.tab.id, tabItems]);
  const onSeeAllProp = props.onSeeAll;
  const rows = useMemo(() => state.discover.appended.filter(section => section.entries.length).map(section => {
    const title = serverTextLabel(defaultI18n, section.heading);
    const target: HomeSeeAll | undefined = section.seeAll && ('rowId' in section.seeAll
      ? {type: 'row', rowId: section.seeAll.rowId, libraryId: state.library.id}
      : {type: 'library', libraryId: state.library.id, ...section.seeAll});
    // The row is as tall as the cards it draws: LibraryCard takes each card's shape from the shared rule (shapeFor), so a
    // music row the server calls "poster" still draws square cards and must not reserve a poster's height.
    const first = section.entries[0];
    const drawn = first && shapeFor(first.kind, 'grid', state.library.kind as ShapeFamily) === 'square' && section.shape !== 'landscape' ? 'square' as const : section.shape;
    return {...section, shape: drawn, title, onSeeAll: target && (() => {
      if (activation.getSnapshot().visible) onSeeAllProp(target, title);
    }), onVisibleRange: (_first: number, last: number) => {
      if (activation.getSnapshot().visible && section.nextCursor && last >= section.entries.length - 10) void destination.nextDiscover(section.id).catch(runtime.reportError);
    }};
  }), [activation, destination, onSeeAllProp, runtime, state.discover.appended, state.library.id, state.library.kind]);
  const markAll = () => {
    const data = state.collection?.getSnapshot();
    if (data?.total === undefined || !actions.markAll) return;
    const {predicates, sort} = state;
    const filter = predicates.length === 0 ? undefined : predicates.length === 1 ? predicates[0] : {all: predicates};
    actions.markAll({selector: {query: {libraryId: state.library.id, pivot: state.tab.pivot ?? '',
      ...(filter ? {filter} : {}), ...(sort ? {sort: [{field: sort.field, direction: sort.direction}]} : {})}},
      pivot: state.tab.pivot ?? 'other', viewTotal: data.total, viewAtLeast: data.totalIsLowerBound === true, read: false,
      applied: () => {
        const now = destination.getSnapshot();
        if (now.predicates === predicates && now.sort === sort) destination.setQuery(predicates, sort);
      }});
  };
  const empty = state.phase === 'ready' && state.unfilteredTotal?.total === 0;
  const emptyCollections = state.tab.id === 'collections';
  const scanning = useFirstScanning(firstScan, state.library.id, empty && !emptyCollections && state.tab.shows !== 'genres' && state.tab.shows !== 'playlists');
  const emptyState: PageStateProps | undefined = empty ? scanning && firstScan ? {
    icon: 'i-library', title: t('next.states.firstScan'), body: t('next.states.firstScanBody', {library: state.library.name}),
    primaryAction: {id: 'view-activity', label: t('next.states.viewActivity'), onPress: firstScan.openActivity},
  } : {icon: 'i-library', title: t(state.tab.shows === 'genres' ? 'library.genres.empty' : state.tab.shows === 'playlists' ? 'next.selection.native.empty.playlist' : emptyCollections ? 'web.saved.empty.collections' : 'library.emptyLibrary'),
    body: t(state.tab.shows === 'genres' ? 'library.genres.emptyBody' : state.tab.shows === 'playlists' ? 'web.saved.playlistEmptyBody' : emptyCollections ? 'web.saved.empty.collectionsBody' : 'library.emptyLibraryBody'),
    primaryAction: {id: 'browse-home', label: t('saved.browseHome'), onPress: () => runtime.onDestination({kind: 'home'})}} : undefined;

  return {t, state, active, ambient: artwork && ['music', 'audiobook'].includes(state.library.kind) ? runtime.ambient(artwork) : undefined,
    filters, generation, openFilters, emptyState, playlists,
    // The library has no list of its own for Playlists, so its refusal says nothing about the playlists drawn there.
    failure: state.phase === 'error' && !playlists ? browseFailure(runtime.error(state.error, destination.retry, 'library')) : undefined,
    summaryError: summaries.phase === 'error',
    retrySummaries,
    tabs,
    menu: tv ? undefined : {...runtime.libraryMenu(state.library), canSaveView: canSave,
      onSaveView: save, onMarkAll: actions.markAll && state.collection ? markAll : undefined,
      shareActions: shareLinkActions(runtime.shareScope?.(), 'library', {libraryId: state.library.id}, {notice: runtime.notice, report: runtime.reportError})},
    save, canSave, saveControl,
    rows,
  };
}

export function useLibraryGrid(props: NativeLibraryScreenProps, source: NativeLibrarySnapshot, tv = false) {
  const {activation, destination, runtime, owner} = props;
  const selection = source.tab.shows === 'genres' || source.tab.shows === 'playlists' ? undefined : props.selection;
  const collection = source.collection!;
  const data = useSyncExternalStore(collection.subscribe, collection.getSnapshot);
  const selected = useSyncExternalStore(selection?.subscribe ?? subscribeEmpty, selection?.getSnapshot ?? getEmpty);
  const grid = useRef<WindowedGridHandle>(null);
  const refresh = usePullRefresh(() => collection.revalidate(), runtime.reportError);
  const savedMemory = destination.getMemory?.() ?? source.memory;
  const initialIndex = useRef(savedMemory.firstVisibleIndex).current;
  const initialOffset = useRef(savedMemory.offset).current;
  const [range, setRange] = useState({first: initialIndex, last: initialIndex});
  const lastRange = useRef(range), offset = useRef(savedMemory.offset);
  const [choice, setView] = useState<{value: 'grid' | 'list'; anchor: number; revision: number}>();
  const view = choice ?? {value: !tv && source.tab.shows === 'tracks' ? 'list' as const : 'grid' as const, anchor: initialIndex, revision: 0};
  const revision = useRef(0);
  const unregister = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => unregister.current?.(), [collection]);
  const restoreUntil = useRef(initialOffset > 0 || initialIndex > 0 ? Date.now() + 800 : 0);
  const restoreTarget = useRef(initialOffset > 0 ? initialOffset : 0);
  const top = useCallback(() => {
    restoreUntil.current = 0;
    restoreTarget.current = 0;
    offset.current = 0;
    grid.current?.scrollToIndex(0);
  }, []);
  const lastQueryRevision = useRef(source.queryRevision);
  useEffect(() => {
    if (source.queryRevision !== lastQueryRevision.current) {
      lastQueryRevision.current = source.queryRevision;
      if (source.queryRevision > 0) top();
    }
  }, [source.queryRevision, top]);
  useEffect(() => tv ? undefined : runtime.registerScrollToTop({kind: 'library', libraryId: source.library.id}, top), [runtime, source.library.id, top, tv]);
  const activeKey = useSyncExternalStore(activation.subscribe, () => {
    const a = activation.getSnapshot();
    return `${a.visible ? 1 : 0}:${a.intent ?? ''}`;
  });
  const isVisible = activeKey.startsWith('1:');
  const activeIntent = activeKey.slice(2);
  const wasVisible = useRef(isVisible);
  useLayoutEffect(() => {
    const returning = !wasVisible.current && isVisible;
    wasVisible.current = isVisible;
    if (tv || !returning || activeIntent !== 'restore') return;
    const remembered = destination.getMemory?.() ?? source.memory;
    if (remembered.offset > 0) {
      restoreUntil.current = Date.now() + 800;
      restoreTarget.current = remembered.offset;
      offset.current = remembered.offset;
      grid.current?.scrollToOffset(remembered.offset, {restore: true});
    } else if (remembered.firstVisibleIndex > 0) {
      restoreUntil.current = Date.now() + 800;
      restoreTarget.current = 0;
      grid.current?.scrollToIndex(remembered.firstVisibleIndex, {restore: true});
    }
  }, [activeIntent, destination, isVisible, source.memory, tv]);
  const onVisibleRange = useCallback((first: number, last: number) => {
    if (revision.current !== view.revision) return;
    if (Date.now() < restoreUntil.current && first === 0 && (offset.current > 20 || restoreTarget.current > 20)) return;
    lastRange.current = {first, last};
    setRange(previous => previous.first === first && previous.last === last ? previous : lastRange.current);
    if (activation.getSnapshot().visible) destination.remember(first, offset.current);
    if (!selection) return;
    const entries: ContentEntry[] = [];
    for (let index = first; index <= last; index++) {
      const entry = collection.itemAt(index);
      if (entry) entries.push(entry);
    }
    unregister.current?.();
    unregister.current = selection.register(destination.getSnapshot(), entries, first, last);
  }, [activation, collection, destination, selection, view.revision]);
  const onScrollOffset = useCallback((value: number) => {
    if (revision.current !== view.revision || !activation.getSnapshot().visible) return;
    if (Date.now() < restoreUntil.current && offset.current > 20
      && (value <= 2 || (restoreTarget.current > 20 && Math.abs(value - restoreTarget.current) > 100))) return;
    offset.current = value;
    destination.remember(lastRange.current.first, value);
  }, [activation, destination, view.revision]);
  const viewValue = view.value;
  const onValueChange = useCallback((value: 'grid' | 'list') => {
    if (!activation.getSnapshot().visible || viewValue === value) return;
    offset.current = 0;
    setView({value, anchor: lastRange.current.first, revision: ++revision.current});
  }, [activation, viewValue]);
  const viewControl = useMemo(() => ({value: viewValue, onValueChange}), [onValueChange, viewValue]);
  const onJump = useCallback((index: number) => {
    restoreUntil.current = 0;
    restoreTarget.current = 0;
    grid.current?.scrollToIndex(index);
  }, []);
  const {capabilities, predicates, sort} = source;
  const libraryKind = source.library.kind;
  const fixedFilter = source.tab.fixedFilter;
  const runtimeText = runtime.text;
  const labelsProp = props.labels;
  const toolbarBase = useMemo(
    () => browseToolbarModel(capabilities!, libraryKind, predicates, sort!, {...runtimeText, owner, textEntry: !tv}),
    [capabilities, libraryKind, owner, predicates, runtimeText, sort, tv],
  );
  const filters = useMemo(() => {
    const base = fixedFilter ?? [];
    if (base.length === 0) return predicates;
    const fixedKeys = new Set(base.map(fixed => JSON.stringify(fixed)));
    return predicates.filter(node => !fixedKeys.has(JSON.stringify(node)));
  }, [fixedFilter, predicates]);
  const model = useMemo(() => ({...toolbarBase, applied: filters}), [filters, toolbarBase]);
  const applied = useMemo(() => {
    if (filters.length === 0) return [];
    const filterKeys = new Set(filters.map(filter => JSON.stringify(filter)));
    return toolbarBase.applied.filter(node => filterKeys.has(JSON.stringify(node)));
  }, [filters, toolbarBase.applied]);
  const appliedChips = useMemo(
    () => libraryAppliedFilters(applied, capabilities!, labelsProp),
    [applied, capabilities, labelsProp],
  );
  const shape = source.tab.shows === 'genres' ? 'genre' : ['music', 'audiobook'].includes(libraryKind) ? 'square' : 'poster';
  const clear = useCallback(() => destination.setQuery((fixedFilter ?? []) as readonly BrowseNode[]), [destination, fixedFilter]);
  const setSort = useCallback((nextSort: NonNullable<NativeLibrarySnapshot['sort']>) => destination.setQuery(predicates, nextSort), [destination, predicates]);
  const remove = useCallback((id: string) => destination.setQuery(predicates.filter(node => JSON.stringify(node) !== id)), [destination, predicates]);
  const reshuffle = useCallback(() => setSort({...sort!, seed: Math.floor(Math.random() * 4294967296)}), [setSort, sort]);
  return {grid, data, collection, selected, selection, refresh, range, view, viewControl, onValueChange, onVisibleRange, onScrollOffset, onJump, top, offset,
    initialIndex: view.revision ? view.anchor : initialIndex, initialOffset: view.revision ? 0 : initialOffset, hasAlphabet: libraryAlphabetRail(data.positionIndex, data.total, sort),
    model, appliedChips, shape: shape as 'genre' | 'square' | 'poster', clear, setSort,
    remove,
    reshuffle,
    filteredEmpty: data.status === 'ready' && data.total === 0 && filters.length > 0,
  };
}

const rememberedTVResource = new WeakMap<NativeShellRuntime, Map<string, Readonly<{key: string; index: number}>>>();

export function useTVLibraryGrid(props: LibraryProps, view: ReturnType<typeof useLibrary> & {tabChosen?: boolean}, regionId: string, toolbarId: string) {
  const {state: source, active} = view, {runtime, activation} = props;
  const grid = useLibraryGrid(props, source, true);
  const registry = useFocusRegistry();
  const resource = source.tab.shows === 'genres' || source.tab.shows === 'playlists';
  const restore = useRef(resource && active.intent === 'restore' ? rememberedTVResource.get(runtime)?.get(regionId) : undefined).current;
  const startingIndex = restore?.index ?? 0;
  const page = Math.floor(startingIndex / grid.collection.pageSize);
  const subscribePage = useCallback((listener: () => void) => grid.collection.subscribePage(page, listener), [grid.collection, page]);
  const pageVersion = useCallback(() => grid.collection.getPageVersion(page), [grid.collection, page]);
  useSyncExternalStore(subscribePage, pageVersion);
  const entry = restore ? grid.collection.residentItems().find(item => nativeLibraryEntryKey(item) === restore.key) ?? grid.collection.itemAt(startingIndex) : grid.collection.itemAt(0);
  const key = entry && nativeLibraryEntryKey(entry);
  const address = key && (registry.entityAddress(regionId, key) ?? {regionId, childId: key});
  const {grid: gridRef, top} = grid;
  const requested = useCallback(() => {
    if (restore) gridRef.current?.scrollToIndex(startingIndex);
    else top();
  }, [gridRef, top, restore, startingIndex]);
  // F-LIB-13/14: a tab chosen by focus changes the page and focus stays on the tab, so the grid does not take it.
  useDestinationEntryFocus({...active, intent: resource && active.intent === 'restore' ? 'enter' : active.intent}, view.emptyState || view.tabChosen ? undefined : address || undefined, requested);
  useTVPageBack(runtime, {kind: 'library', libraryId: source.library.id}, true, {
    registerTop: true, scope: JSON.stringify([active.revision, source.queryRevision, source.tab.id]),
    current: () => activation.getSnapshot().visible && !view.emptyState && !view.filters?.getSnapshot().open,
    start: () => {
      const first = grid.collection.itemAt(0);
      return first ? registry.entityAddress(regionId, nativeLibraryEntryKey(first)) ?? {regionId, childId: nativeLibraryEntryKey(first)} : undefined;
    },
    atTop: () => grid.offset.current <= 0, scrollTop: grid.top,
  });
  const selected = grid.selected?.active;
  const ids = nativeDestinationFocusIds(runtime.getSnapshot().authority), tabs = ids.libraryTabs(source.library.id);
  const appliedId = `${toolbarId}.applied`;
  const applied = grid.appliedChips.length > 0;
  const count = grid.data.total === undefined ? undefined : view.t(grid.data.totalIsLowerBound ? 'lib.countAtLeast' : 'lib.count', {count: grid.data.total, pivot: source.tab.pivot ?? 'other'});
  const unfiltered = applied && source.unfilteredTotal;
  // F-LIB-43/44: Down from the toolbar goes to the grid's remembered card. When that card has left the mounted window (after
  // Jump to, say), it falls back to the region's entry, which is then the first card in view, not the first card mounted.
  // When Jump to targets an index that stays inside the mounted window (e.g. smaller libraries), briefly switch entryPolicy
  // to 'entry' so Left from the A–Z bar lands on the jumped-to card instead of an earlier remembered card.
  const [jumpedIndex, setJumpedIndex] = useState<number>();
  useEffect(() => { setJumpedIndex(undefined); }, [source.queryRevision, source.tab.id]);
  const jumpedEntry = jumpedIndex !== undefined ? grid.collection.itemAt(jumpedIndex) : undefined;
  const jumpedKey = jumpedEntry && nativeLibraryEntryKey(jumpedEntry);
  const inView = !restore && grid.range.first > 0 ? grid.collection.itemAt(grid.range.first) : undefined;
  const inViewKey = inView && nativeLibraryEntryKey(inView);
  const regionEntry = jumpedKey
    ? registry.entityAddress(regionId, jumpedKey)?.childId ?? jumpedKey
    : inViewKey ? registry.entityAddress(regionId, inViewKey)?.childId ?? inViewKey : address ? address.childId : undefined;
  const alphabetId = `${regionId}.alphabet`, alphabet = grid.hasAlphabet;
  const toolbar = useMemo(
    () => ({id: toolbarId, enabled: active.visible && !selected, edges: {left: ids.rail, up: tabs, down: applied ? appliedId : regionId}}),
    [active.visible, applied, appliedId, ids.rail, regionId, selected, tabs, toolbarId],
  );
  const appliedRegion = useMemo(
    () => ({id: appliedId, enabled: active.visible, edges: {left: ids.rail, up: toolbarId, down: regionId}}),
    [active.visible, appliedId, ids.rail, regionId, toolbarId],
  );
  const {onJump: gridOnJump} = grid;
  const onJump = useCallback((index: number) => {
    setJumpedIndex(index);
    gridOnJump(index);
  }, [gridOnJump]);
  const onItemFocus = useCallback((item: ContentEntry, index: number) => {
    setJumpedIndex(current => (current === undefined ? current : undefined));
    if (!resource || !activation.getSnapshot().visible) return;
    let memory = rememberedTVResource.get(runtime);
    if (!memory) {memory = new Map(); rememberedTVResource.set(runtime, memory);}
    memory.delete(regionId);
    memory.set(regionId, {key: nativeLibraryEntryKey(item), index});
    if (memory.size > 64) memory.delete(memory.keys().next().value!);
  }, [activation, regionId, resource, runtime]);
  const region = useMemo(() => ({
    id: regionId, entry: regionEntry, ...(jumpedIndex !== undefined ? {entryPolicy: 'entry' as const} : {}), enabled: active.visible,
    edges: {left: ids.rail, up: applied ? appliedId : toolbarId, ...(alphabet ? {right: alphabetId} : {})},
    screenStart: {regionId: toolbarId, childId: 'sort'}, count: grid.data.total,
  }), [regionId, regionEntry, jumpedIndex, active.visible, ids.rail, applied, appliedId, toolbarId, alphabet, alphabetId, grid.data.total]);
  const alphabetRegion = useMemo(
    () => alphabet ? {id: alphabetId, enabled: active.visible && !selected, edges: {left: regionId}} : undefined,
    [alphabet, alphabetId, active.visible, selected, regionId],
  );
  return {...grid,
    count: count && unfiltered ? view.t('title.shownOfTotal', {shown: defaultI18n.number(grid.data.total!), total: view.t(unfiltered.totalIsLowerBound ? 'lib.countAtLeast' : 'lib.count', {count: unfiltered.total, pivot: source.tab.pivot ?? 'other'})}) : count,
    initialIndex: restore ? startingIndex : grid.initialIndex,
    toolbar,
    applied: appliedRegion,
    region,
    alphabet: alphabetRegion,
    onJump,
    onItemFocus,
  };
}

export type LibraryOverviewProps = {
  directory: LibraryProps['directory']; runtime: LibraryProps['runtime']; activation: LibraryProps['activation'];
  openLibrary: (id: string) => void; editPins: () => void;
};

export function useLibraryOverview({directory, runtime, activation, openLibrary}: LibraryOverviewProps) {
  const state = useSyncExternalStore(directory.subscribe, directory.getSnapshot);
  const active = useSyncExternalStore(activation.subscribe, activation.getSnapshot);
  const reload = () => {void directory.load(true).catch(runtime.reportError);};
  useEffect(() => {if (active.visible) void directory.load(true).catch(runtime.reportError);}, [active.visible, active.revision, directory, runtime]);
  return {active: active.visible, t, loading: state.phase === 'loading' && !state.libraries.length,
    failure: state.phase === 'error' ? browseFailure(runtime.error(state.error, reload)) : undefined,
    libraries: state.libraries.map(({id, name, kind, summary}) => ({
      id, title: name, shape: kind === 'music' || kind === 'audiobook' ? 'square' as const : 'poster' as const,
      covers: summary.coverUrls.flatMap(path => runtime.artwork(path) ?? []),
      glyph: [...name][0],
      ambient: summary.latestArtwork ? runtime.ambient(summary.latestArtwork) : undefined,
      caption: libraryCounts(summary.counts),
      onNavigate: () => openLibrary(id),
    })),
  };
}

function libraryCounts(counts: Parameters<typeof visibleLibraryCounts>[0]) {
  return visibleLibraryCounts(counts).map(part => ({id: part.kind, role: 'value' as const,
    text: t(part.atLeast ? 'lib.countAtLeast' : 'lib.count', {count: part.count, pivot: part.pivot})}));
}

/** The Playlists tab's source, read as the tab is shown. */
export function useLibraryPlaylists(port: NativeLibraryPlaylists, runtime: NativeShellRuntime) {
  const source = port.source();
  const select = useCallback((route: Parameters<NativeSavedViewDestination['select']>[0]) => {void source.select(route).catch(runtime.reportError);}, [runtime, source]);
  useEffect(() => select({view: 'playlists'}), [select]);
  return {source, select};
}

const rememberedMusicShelf = new WeakMap<LibraryProps['destination'], {regionId: string; childId: string}>();

export function useTVLibrary(props: LibraryProps) {
  const view = useLibrary(props, true), {state, active} = view;
  const ids = nativeDestinationFocusIds(props.runtime.getSnapshot().authority);
  const id = state.library.id, tabsId = ids.libraryTabs(id), toolbarId = ids.libraryToolbar(id);
  const gridId = ids.libraryGrid(id, state.tab.id), stateId = `${gridId}.state`;
  const registry = useFocusRegistry(), [retryEpoch, setRetryEpoch] = useState(0), retryPressed = useRef(false);
  const subscribeStateFocus = useCallback((listener: () => void) => registry.subscribeRegion(stateId, listener), [registry, stateId]);
  const stateFocused = useCallback(() => registry.attachedFocus()?.regionId === stateId, [registry, stateId]);
  const emptyFocused = useSyncExternalStore(subscribeStateFocus, stateFocused, stateFocused);
  const lastEmpty = useRef<{id: string; state: PageStateProps} | undefined>(undefined);
  if (view.emptyState) lastEmpty.current = {id: stateId, state: view.emptyState};
  // A first scan can populate the grid while its empty-page action owns focus.
  const heldEmpty = !view.failure && active.visible && lastEmpty.current?.id === stateId && emptyFocused
    ? lastEmpty.current.state : undefined;
  const emptyState = view.emptyState ?? heldEmpty;
  if (!emptyState) lastEmpty.current = undefined;
  useEffect(() => {
    if (!active.visible) retryPressed.current = false;
    else if (state.phase === 'error' && retryPressed.current) {
      retryPressed.current = false;
      setRetryEpoch(epoch => epoch + 1);
    }
  }, [active.visible, state.phase]);
  const request = useMemo(() => {
    // A failed retry is a new request to focus Try again.
    void retryEpoch;
    return createDestinationEntryFocus(registry);
  }, [registry, retryEpoch]);
  const retry = view.failure?.primaryAction;
  const failure = view.failure && retry?.id === 'retry' ? {...view.failure, primaryAction: {...retry, onPress: (event: Parameters<typeof retry.onPress>[0]) => {
    retryPressed.current = true;
    retry.onPress(event);
  }}} : view.failure;
  const firstAction = (failure ?? emptyState)?.primaryAction?.id;
  useDestinationEntryFocus(active, firstAction ? {regionId: stateId, childId: firstAction} : undefined, undefined, request);
  // F-LIB-13/14: moving along the tabs changes the page as focus lands, and focus stays on the tab. The catalogue and the
  // shelves are different pages, so the tabs are drawn anew; the tab chosen asks for focus as it is drawn, until it has it.
  // Between two catalogues (Artists to Albums) the page is drawn twice, loading then the grid, so the ask lasts until the
  // tab has focus on the loaded page.
  const tabChosen = useRef<number | undefined>(undefined), [refocusTab, setRefocusTab] = useState<string>();
  const refocusTabRef = useRef<string | undefined>(undefined);
  refocusTabRef.current = refocusTab;
  // When returning via Back from a pushed detail route onto an already-mounted Library page,
  // Android TV uncovers baseLayer synchronously before layer-stack's rAF restores focus to the
  // opener card. Guard against Frame-0 native focus recovery dropping onto the first tab ("Discover")
  // and wiping the active tab, filter, and scroll position before focus restoration completes.
  const wasVisible = useRef(active.visible);
  const restoreTabGuard = useRef(false);
  const restoreGuardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearRestoreGuard = useCallback(() => {
    restoreTabGuard.current = false;
    if (restoreGuardTimer.current !== undefined) {clearTimeout(restoreGuardTimer.current); restoreGuardTimer.current = undefined;}
  }, []);
  if (!wasVisible.current && active.visible && active.intent === 'restore') restoreTabGuard.current = true;
  wasVisible.current = active.visible;
  useEffect(() => {
    if (!active.visible || active.intent !== 'restore') {clearRestoreGuard(); return;}
    restoreTabGuard.current = true;
    if (restoreGuardTimer.current !== undefined) clearTimeout(restoreGuardTimer.current);
    restoreGuardTimer.current = setTimeout(() => {restoreGuardTimer.current = undefined; restoreTabGuard.current = false;}, 400);
    (restoreGuardTimer.current as {unref?: () => void} | undefined)?.unref?.();
    const off = registry.subscribe(() => {
      const focused = registry.capture();
      if (!focused) return;
      if (focused.regionId !== tabsId || focused.childId === state.tab.id) clearRestoreGuard();
    });
    return () => {off(); clearRestoreGuard();};
  }, [active.visible, active.intent, active.revision, clearRestoreGuard, registry, state.tab.id, tabsId]);
  const settled = state.phase !== 'loading' && state.phase !== 'idle';
  // When switching between Discover (rows) and a catalogue tab (Shows/Movies), LibraryPage
  // swaps BrowseFrame trees and mounts a fresh Tabs strip. Guard against Kepler's FocusFinder
  // dropping transient Frame-0 focus onto the first tab ("discover") before refocusTab lands.
  useEffect(() => {
    if (!refocusTab || !active.visible) return;
    let cancelled = false;
    const attempt = () => {
      if (cancelled || refocusTabRef.current !== refocusTab) return;
      if (registry.capture()?.regionId === tabsId && registry.capture()?.childId === refocusTab) {
        if (settled) setRefocusTab(undefined);
        return;
      }
      registry.focus({regionId: tabsId, childId: refocusTab});
    };
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(attempt) : undefined;
    const timer = setTimeout(() => {if (!cancelled && refocusTabRef.current === refocusTab) setRefocusTab(undefined);}, 600);
    (timer as {unref?: () => void} | undefined)?.unref?.();
    return () => {
      cancelled = true;
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [active.visible, refocusTab, registry, settled, tabsId, state.collection]);
  const discoverRows = state.tab.shows === 'rows';
  const musicDiscover = state.library.kind === 'music' && state.tab.id === 'discover';
  const mixPort = musicDiscover ? props.runtime.mixes : undefined;
  const mixes = useSyncExternalStore(mixPort?.subscribe ?? subscribeEmpty, mixPort?.getSnapshot ?? getEmpty);
  const musicRows = mixes?.phase === 'ready' ? mixes.rows : [];
  const mixId = `${gridId}.mixes`, recent = view.rows.findIndex(row => row.id === 'recently_played');
  const rows = useMemo(
    () => musicDiscover && recent > 0 ? [view.rows[recent]!, ...view.rows.filter((_, index) => index !== recent)] : view.rows,
    [musicDiscover, recent, view.rows],
  );
  // A row's region is named by its row, not its place: a row arriving above (Continue Watching on a fresh launch) took the
  // place-named region while the row it pushed down still held the same title there, and TV red-screened on the duplicate
  // live card (Apple TV, Films › Discover, 21 Nov).
  const rowId = (index: number) => `${gridId}.row.${rows[index]?.id ?? index}`;
  const mixAfter = recent >= 0 ? rows[0]?.id : undefined;
  const regions = rows.map((_, index) => rowId(index));
  if (musicRows.length) regions.splice(mixAfter ? 1 : 0, 0, mixId);
  const edges = (region: string) => {
    const index = regions.indexOf(region);
    return {left: ids.rail, up: regions[index - 1] ?? tabsId, down: index < 0 ? undefined : regions[index + 1]};
  };
  const firstChild = (region: string) => {
    if (region === mixId) return musicRows[0] && `music-mix:${musicRows[0].id}`;
    const entry = rows.find((_, index) => rowId(index) === region)?.entries[0];
    return entry && nativeLibraryEntryKey(entry);
  };
  const remembered = active.intent === 'restore' ? rememberedMusicShelf.get(props.destination) : undefined;
  const anchor = !!props.mixAnchor && active.intent !== 'restore';
  const waitingForMix = anchor && mixPort && (mixes?.phase === 'idle' || mixes?.phase === 'loading');
  const startRegion = remembered && firstChild(remembered.regionId) ? remembered.regionId
    : anchor && musicRows.length ? mixId : regions[0];
  const startChild = startRegion && (remembered?.regionId === startRegion && registry.child(remembered) ? remembered.childId : firstChild(startRegion));
  const discoverShelves = !state.collection && discoverRows;
  const allowShelfFocus = discoverShelves && settled && !waitingForMix && !failure && !emptyState && tabChosen.current !== active.revision;
  const shelfEntry = startRegion && startChild ? {regionId: startRegion, childId: startChild} : {regionId: tabsId, childId: state.tab.id};
  useDestinationEntryFocus({...active, intent: active.intent === 'restore' ? 'enter' : active.intent},
    allowShelfFocus ? shelfEntry : undefined);
  const rememberShelf = useCallback((regionId: string, childId: string) => {
    if (!discoverRows || !props.activation.getSnapshot().visible) return;
    rememberedMusicShelf.set(props.destination, {regionId, childId});
    setRefocusTab(current => current ? undefined : current);
  }, [discoverRows, props.activation, props.destination]);
  // Pinned Focus-Stage Hero + clipped active-row viewport for TV Library Discover.
  const [focusedDiscover, setFocusedDiscover] = useState<Readonly<{libraryId: string; rowId: string; entryId: string}>>();
  const [repeating, setRepeating] = useState(false);
  const vertical = useFocusAnchor(false, active.visible && discoverRows, 'start');
  const {anchor: anchorVertical, move: moveVertical} = vertical;
  const topBleed = tvFocusHeroSpec.rowsTopBleed;
  const discoverHeaderHeight = 128;
  const defaultViewportHeight = heroSpec.tvHome.canvasHeight - (tvFocusHeroSpec.discover?.height ?? 272) - discoverHeaderHeight;
  const shelfPositions = useRef(new Map<string, {y: number; height: number}>());
  const rowsTopRef = useRef<number | undefined>(undefined);
  const contentHeightRef = useRef<number>(defaultViewportHeight);
  const viewportHeightRef = useRef<number>(defaultViewportHeight);
  const focusedShelfRef = useRef<string | undefined>(undefined);
  const anchorShelf = useCallback((shelfId: string) => {
    const box = shelfPositions.current.get(shelfId);
    if (!box) return;
    anchorVertical(box.y + (rowsTopRef.current ?? topBleed), box.height, viewportHeightRef.current, contentHeightRef.current, topBleed, heroSpec.tvHome.bottomClear);
  }, [anchorVertical, topBleed]);
  const anchorShelfRef = useRef(anchorShelf);
  anchorShelfRef.current = anchorShelf;
  useEffect(() => {
    focusedShelfRef.current = undefined;
    shelfPositions.current.clear();
    if (discoverRows) moveVertical(0, true);
  }, [discoverRows, id, moveVertical, state.tab.id]);
  const onShelfCardFocus = useCallback((shelfRowId: string, entry: ContentEntry) => {
    const entryId = nativeLibraryEntryKey(entry);
    setFocusedDiscover(previous => previous?.libraryId === id && previous.rowId === shelfRowId && previous.entryId === entryId
      ? previous : {libraryId: id, rowId: shelfRowId, entryId});
    // Horizontal Left/Right moves inside the same shelf must never re-invoke vertical row anchoring.
    const sameShelf = focusedShelfRef.current === shelfRowId;
    focusedShelfRef.current = shelfRowId;
    if (sameShelf) return;
    requestAnimationFrame(() => {
      if (props.activation.getSnapshot().visible && focusedShelfRef.current === shelfRowId) anchorShelfRef.current(shelfRowId);
    });
  }, [id, props.activation]);
  const onMixFocus = useCallback((cardId: string) => {
    rememberShelf(mixId, cardId);
    // Keep last-focused media item's hero intact when focusing the mixes row; still anchor the row into view.
    const sameShelf = focusedShelfRef.current === mixId;
    focusedShelfRef.current = mixId;
    if (sameShelf) return;
    requestAnimationFrame(() => {
      if (props.activation.getSnapshot().visible && focusedShelfRef.current === mixId) anchorShelfRef.current(mixId);
    });
  }, [mixId, props.activation, rememberShelf]);
  const onDiscoverContentHeight = useCallback((height: number) => {
    if (!Number.isFinite(height) || height <= 0 || Math.abs(contentHeightRef.current - height) < 1) return;
    contentHeightRef.current = height;
    if (props.activation.getSnapshot().visible && focusedShelfRef.current) anchorShelfRef.current(focusedShelfRef.current);
  }, [props.activation]);
  const onShelfLayout = useCallback((shelfId: string): ViewProps['onLayout'] => event => {
    const relative = event.nativeEvent.layout;
    shelfPositions.current.set(shelfId, relative);
    if (props.activation.getSnapshot().visible && focusedShelfRef.current === shelfId) anchorShelfRef.current(shelfId);
  }, [props.activation]);
  const setDiscoverRowsTop = useCallback((top: number) => {
    rowsTopRef.current = top;
    if (props.activation.getSnapshot().visible && focusedShelfRef.current) anchorShelfRef.current(focusedShelfRef.current);
  }, [props.activation]);
  const setDiscoverViewportHeight = useCallback((height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    viewportHeightRef.current = height;
    if (props.activation.getSnapshot().visible && focusedShelfRef.current) anchorShelfRef.current(focusedShelfRef.current);
  }, [props.activation]);
  useTVPageBack(props.runtime, {kind: 'library', libraryId: id}, discoverRows && !state.collection, {
    registerTop: true, scope: JSON.stringify([active.revision, state.tab.id, 'discover']),
    current: () => props.activation.getSnapshot().visible && discoverRows && !state.collection && !emptyState && !failure,
    start: () => {
      const firstRegion = regions[0], childId = firstRegion && firstChild(firstRegion);
      return firstRegion && childId ? {regionId: firstRegion, childId} : undefined;
    },
    atTop: () => vertical.offset.value <= 0,
    scrollTop: () => moveVertical(0, true),
  });
  const hasDiscoverMedia = discoverRows && !state.collection && settled && !failure && !emptyState && rows.some(row => row.entries.length > 0);
  const focusedDiscoverEntry = useMemo(() => {
    if (!hasDiscoverMedia) return undefined;
    if (focusedDiscover && focusedDiscover.libraryId === id) {
      const row = rows.find(value => value.id === focusedDiscover.rowId);
      const match = row?.entries.find(entry => nativeLibraryEntryKey(entry) === focusedDiscover.entryId);
      if (match) return match;
    }
    return rows.find(row => row.entries.length > 0)?.entries[0];
  }, [focusedDiscover, hasDiscoverMedia, id, rows]);
  const discoverPreview = useMemo(
    () => focusedDiscoverEntry ? tvFocusHeroCandidate(focusedDiscoverEntry, props.runtime.text, undefined, props.runtime.artwork) : undefined,
    [focusedDiscoverEntry, props.runtime.artwork, props.runtime.text],
  );
  const discoverRepeating = repeating || vertical.repeating;
  const createDiscoverPrefetch = props.runtime.createDetailPrefetch;
  const discoverDwellPrefetch = useMemo(
    () => createDiscoverPrefetch?.(() => props.activation.getSnapshot().visible),
    [createDiscoverPrefetch, props.activation],
  );
  useEffect(() => () => discoverDwellPrefetch?.dispose(), [discoverDwellPrefetch]);
  useEffect(() => {
    if (!discoverDwellPrefetch) return;
    if (!active.visible || !hasDiscoverMedia || discoverRepeating || !focusedDiscoverEntry) {
      discoverDwellPrefetch.cancel();
      return;
    }
    discoverDwellPrefetch.focus({
      id: focusedDiscoverEntry.id,
      kind: focusedDiscoverEntry.kind,
      libraryId: focusedDiscoverEntry.libraryId,
      showId: focusedDiscoverEntry.show?.id,
    });
  }, [active.visible, discoverDwellPrefetch, discoverRepeating, focusedDiscoverEntry, hasDiscoverMedia]);
  const discoverScroll = useMemo(() => hasDiscoverMedia ? {
    testID: 'tv-library-discover-scroll',
    ref: vertical.scrollRef,
    style: vertical.scrollStyle,
    onScroll: vertical.onScroll,
    onScrollBeginDrag: vertical.stop,
    onContentHeight: onDiscoverContentHeight,
  } : undefined, [hasDiscoverMedia, onDiscoverContentHeight, vertical.onScroll, vertical.scrollRef, vertical.scrollStyle, vertical.stop]);
  return {...view, failure, emptyState, gridId, toolbarId, tabsId, stateId, rail: ids.rail, tabChosen: tabChosen.current === active.revision,
    tabs: {...view.tabs, region: {id: tabsId, entry: state.tab.id, enabled: active.visible,
      screenStart: allowShelfFocus && startRegion && startChild ? shelfEntry : undefined,
      edges: {left: ids.rail, up: TV_MINI_PLAYER_REGION,
      down: firstAction ? stateId : view.playlists ? `${gridId}.cards` : state.collection ? toolbarId : regions[0]}},
      itemProps: (item: {value: string}) => ({focusId: item.value, preferredFocus: refocusTab === item.value, onFocus: () => {
        if (state.tab.id !== item.value) {
          if (restoreTabGuard.current) return;
          if (refocusTabRef.current && refocusTabRef.current === state.tab.id && item.value !== refocusTabRef.current) {
            registry.focus({regionId: tabsId, childId: refocusTabRef.current});
            return;
          }
          tabChosen.current = active.revision; setRefocusTab(item.value); view.tabs.onValueChange(item.value);
        } else {
          clearRestoreGuard();
          if (refocusTab && settled) setRefocusTab(undefined);
        }
      }})},
    shelves: rows.map((row, index) => ({...row, focus: {id: rowId(index), enabled: active.visible, edges: edges(rowId(index))},
      onLayout: onShelfLayout(row.id), onCardFocus: (entry: ContentEntry) => onShelfCardFocus(row.id, entry)})),
    mix: mixPort && {port: mixPort, after: mixAfter, focus: {id: mixId, ...edges(mixId)},
      error: anchor && mixes?.phase === 'error' ? mixes.error : undefined,
      onCardFocus: onMixFocus, onLayout: onShelfLayout(mixId)},
    discoverEmpty: musicDiscover && !regions.length && state.discover.projection?.empty
      ? serverTextLabel(defaultI18n, state.discover.projection.empty) : undefined,
    discoverHero: hasDiscoverMedia ? {
      preview: discoverPreview,
      repeating: repeating || vertical.repeating,
      setRepeating,
      scroll: discoverScroll,
      setRowsTop: setDiscoverRowsTop,
      setViewportHeight: setDiscoverViewportHeight,
      showBackdrops: props.runtime.appearanceShowBackdrops !== false,
    } : undefined,
    musicDiscover, rememberShelf,
    pageState: firstAction ? {id: stateId, entry: firstAction,
      edges: {left: ids.rail, up: tabsId, ...(!view.emptyState && heldEmpty && state.collection ? {down: gridId, right: gridId} : {})}} : undefined,
  };
}
