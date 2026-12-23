import React, {useCallback} from 'react';
import {heroSpec} from '@portico/design';
import {realBackdropArt} from '../../../../../../packages/client-core/src/image-meta';
import {BrowseFrame, type BrowseHeaderProps} from '../../../kit/frames';
import {BrowseGrid} from '../../../kit/frames/BrowseGrid';
import {BrowseToolbar, FilteredEmpty} from '../../../kit/browse';
import {AlphabetRail, TVFocusHero, TVFocusHeroBackdrop, tvFocusHeroSpec, useTVFocusHero, type ArtworkRenderContext} from '../../../kit/layout';
import {LibraryCard} from '../../../kit/browse/LibraryCard';
import {LibraryShelf} from '../../../kit/browse/LibraryShelf';
import {useLibraryFrameFilters} from '../../../kit/browse/LibraryFilterFields';
import {HomeHeroArt, HomeHeroFacts, HomeRemoteHint, type TVFocusHeroCandidate} from '../../../kit/home';
import {StateView} from '../../../kit/states';
import {Artwork} from '../../../kit/artwork';
import {Banner} from '../../../kit/overlays';
import {FocusItem} from '../../../kit/focus';
import {MusicMixesRow} from '../../../kit/music/MusicMixesRow';
import {homeCardText} from '../../../screens/home/model';
import {useTVBackdropStage} from '../../../shell/tv-backdrop';
import {nativeLibraryEntryKey, useLibraryPlaylists, useTVLibrary, useTVLibraryGrid, type LibraryProps, type NativeLibraryPlaylists} from '../../shared/library/useLibrary';
import {SavedTVDirectory} from '../saved/SavedDirectoryPage';

type TVShelfEntry = Parameters<typeof nativeLibraryEntryKey>[0];
type TVShelfRenderItem = React.ComponentProps<typeof LibraryShelf<TVShelfEntry>>['renderItem'];
type CachedTVShelfRenderer = {
  deps: readonly unknown[];
  onCardFocus: (entry: TVShelfEntry) => void;
  rememberShelf: ReturnType<typeof useTVLibrary>['rememberShelf'];
  renderItem: TVShelfRenderItem;
};
const tvShelfRenderersByRuntime = new WeakMap<object, Map<string, CachedTVShelfRenderer>>();

function tvShelfRendererCache(runtime: object) {
  let cache = tvShelfRenderersByRuntime.get(runtime);
  if (!cache) {
    cache = new Map();
    tvShelfRenderersByRuntime.set(runtime, cache);
  }
  return cache;
}

export function LibraryPage(props: LibraryProps) {
  const view = useTVLibrary(props), {state, active, t} = view;
  const {runtime, destination, actions, labels, owner, shelfSelection} = props;
  const shelfRenderers = tvShelfRendererCache(runtime);
  const filters = useLibraryFrameFilters({draft: view.filters, generation: view.generation, source: state, runtime, labels, owner, live: false});
  const discoverHero = view.discoverHero;
  const stagedHero = useTVFocusHero<TVFocusHeroCandidate>({
    focusedEntry: discoverHero?.preview,
    repeating: discoverHero?.repeating,
    resetKey: `${state.library.id}:${state.tab.id}`,
  });
  const discoverArtPath = !state.collection && !view.failure && discoverHero && stagedHero
    ? realBackdropArt(stagedHero.entry)
    : undefined;
  const usesShellBackdrop = useTVBackdropStage('base', {
    artPath: discoverArtPath,
    showBackdrops: discoverHero?.showBackdrops !== false,
    topScrim: Boolean(discoverArtPath),
    visible: Boolean(discoverArtPath),
  });
  const header: BrowseHeaderProps = {title: state.library.name, library: true, tabs: view.tabs};
  const notice = view.summaryError && <Banner placement="inline" variant="notice" tone="warning" icon="i-alert"
    message={t('next.browse.librarySummariesUnavailable')} action={{label: t('next.states.tryAgain'), onPress: view.retrySummaries}}/>;
  if (view.playlists) return <BrowseFrame testID="library-frame" header={header}
    grid={<LibraryPlaylists {...props} port={view.playlists} regionId={view.gridId} tabsId={view.tabsId} rail={view.rail} visible={active.visible}/>}/>;
  if (state.collection && !view.failure) return <TVCatalogue {...props} view={view} header={header} filters={filters} notice={notice}/>;
  const loading = state.phase === 'loading' || state.phase === 'idle';
  const pageState = view.failure ?? view.emptyState;
  const shelfBar = shelfSelection?.render(path => path && <Artwork source={runtime.artwork(path)}/>);
  const mix = view.mix;
  const mixRow = mix && <MusicMixesRow port={mix.port} artwork={runtime.artwork} reportError={runtime.reportError}
    active={active.visible} focus={mix.focus} onCardFocus={mix.onCardFocus} onLayout={mix.onLayout}/>;
  const renderArtwork = (candidate: TVFocusHeroCandidate, context: ArtworkRenderContext) => {
    const artPath = realBackdropArt(candidate.entry);
    return <HomeHeroArt ambient={runtime.ambient(artPath)}
      picture={discoverHero?.showBackdrops !== false ? runtime.artwork(artPath) : undefined}
      context={context} width={heroSpec.tvHome.canvasWidth} height={tvFocusHeroSpec.backdropHeight} visible={active.visible}/>;
  };
  const renderMetadata = (candidate: TVFocusHeroCandidate) => (
    <HomeHeroFacts facts={candidate.facts ?? []} continuation={homeCardText(candidate.entry, true, runtime.text)}/>
  );
  // OK on a library's card always opens its page; only Home's Continue Watching plays from the card.
  const renderHint = () => <HomeRemoteHint resume={false} action="details" text={runtime.text}/>;
  const backdrop = !usesShellBackdrop && discoverHero && stagedHero ? (
    <TVFocusHeroBackdrop testID="tv-library-discover-hero-backdrop" entry={stagedHero} visible={active.visible} topScrim
      renderArtwork={renderArtwork} onArtworkError={(error, candidate) => runtime.onArtworkError(error, candidate.entry)}/>
  ) : undefined;
  const pinnedHero = discoverHero ? (
    <TVFocusHero testID="tv-library-discover-hero" stage="discover" entry={stagedHero}
      renderMetadata={renderMetadata} renderHint={renderHint}/>
  ) : undefined;
  return <BrowseFrame testID="library-frame" header={header} backdrop={backdrop} pinnedHero={pinnedHero}
    scroll={discoverHero?.scroll}
    onRowsLayout={discoverHero ? event => discoverHero.setRowsTop(event.nativeEvent.layout.y) : undefined}
    onViewportLayout={discoverHero ? event => discoverHero.setViewportHeight(event.nativeEvent.layout.height) : undefined}
    notice={view.musicDiscover ? undefined : notice}
    toolbar={view.musicDiscover && (notice || shelfBar) ? <>{notice}{shelfBar}</> : undefined}
    state={pageState ? {...pageState, focus: view.pageState} : loading ? {kind: 'loading'} : undefined}
    grid={loading && state.tab.shows !== 'rows'}>
    {!view.musicDiscover && shelfBar}
    {state.discover.error ? <StateView {...runtime.error(state.discover.error, destination.retry, 'library')}/> : null}
    {mix?.error !== undefined && <StateView {...runtime.error(mix.error, () => {void mix.port.load().catch(runtime.reportError);}, 'library')}/>}
    {view.discoverEmpty && <StateView title={view.discoverEmpty}/>}
    {!mix?.after && mixRow}
    {view.shelves.map(row => {
      const cacheKey = `${state.library.id}:${row.id}`;
      const wide = row.shape === 'landscape';
      const deps = [state.library.kind, wide, runtime, actions, shelfSelection, row.focus.id, active.visible] as const;
      let cached = shelfRenderers.get(cacheKey);
      if (!cached || deps.some((value, at) => !Object.is(value, cached!.deps[at]))) {
        const entryCache: CachedTVShelfRenderer = {
          deps,
          onCardFocus: row.onCardFocus,
          rememberShelf: view.rememberShelf,
          renderItem: (entry, cell, width, onCaptionLayout) => {
            const selected = shelfSelection?.item(entry);
            return <LibraryCard entry={entry} family={state.library.kind} width={width} wide={wide} runtime={runtime} actions={actions}
              focusId={cell.focusId} onFocus={() => {cell.onFocus(); entryCache.rememberShelf(row.focus.id, cell.focusId ?? cell.id); entryCache.onCardFocus(entry);}}
              onBlur={cell.onBlur} selected={selected} onSelect={selected?.onEnter} onCaptionLayout={onCaptionLayout} disabled={!active.visible}/>;
          },
        };
        cached = entryCache;
        shelfRenderers.set(cacheKey, cached);
      } else {
        cached.onCardFocus = row.onCardFocus;
        cached.rememberShelf = view.rememberShelf;
      }
      return <React.Fragment key={row.id}>
        <LibraryShelf title={row.title} items={row.entries} onLayout={row.onLayout}
          shape={row.shape === 'landscape' ? 'wide' : row.shape ?? 'poster'} focus={row.focus} getKey={nativeLibraryEntryKey}
          onVisibleRange={row.onVisibleRange} onRepeatingChange={discoverHero?.setRepeating}
          renderItem={cached.renderItem}/>
        {mix?.after === row.id && mixRow}
      </React.Fragment>;
    })}
  </BrowseFrame>;
}

/** A music library's Playlists tab: the viewer's own playlists, the same directory Saved shows. */
function LibraryPlaylists({port, regionId, tabsId, rail, visible, runtime, libraries, activation}: LibraryProps & {
  port: NativeLibraryPlaylists; regionId: string; tabsId: string; rail: string; visible: boolean;
}) {
  const {source, select} = useLibraryPlaylists(port, runtime);
  return <SavedTVDirectory view="playlists" destination={source} runtime={runtime} libraries={libraries} enabled={visible} activation={activation}
    regionId={regionId} edges={{up: tabsId, left: rail}} select={select} openPlaylist={card => port.openPlaylist(card.id)} openResource={() => {}}/>;
}

function TVCatalogue(props: LibraryProps & {
  view: ReturnType<typeof useTVLibrary>; header: BrowseHeaderProps; filters: React.ComponentProps<typeof BrowseFrame>['filters']; notice: React.ReactNode;
}) {
  const {view, header, filters, notice, runtime, destination, labels, actions} = props;
  const {state, active} = view, grid = useTVLibraryGrid(props, view, view.gridId, view.toolbarId);
  const libraryKind = state.library.kind, visible = active.visible, startSelection = grid.selection?.start;
  const renderGridItem = useCallback((entry: Parameters<typeof nativeLibraryEntryKey>[0], cell: {focusId?: string; onFocus: () => void; onBlur: () => void; selection?: Parameters<typeof LibraryCard>[0]['selected']}, width: number, onCaptionLayout?: (height: number) => void) =>
    <LibraryCard entry={entry} family={libraryKind} width={width} runtime={runtime} actions={actions}
      focusId={cell.focusId} onFocus={cell.onFocus} onBlur={cell.onBlur} selected={cell.selection}
      onSelect={cell.selection?.onEnter ?? startSelection} onCaptionLayout={onCaptionLayout} disabled={!visible}/>,
  [actions, libraryKind, runtime, startSelection, visible]);
  const renderNativeSlot = useCallback((entry: Parameters<typeof nativeLibraryEntryKey>[0] | undefined, cell: {index: number; focusId: string; entityId?: string; waiting: boolean; source: string; onFocus: () => void; onBlur: () => void; selection?: Parameters<typeof LibraryCard>[0]['selected']}, width: number, height: number, onCaptionLayout?: (height: number) => void) =>
    <FocusItem focusId={cell.focusId} entityId={cell.entityId} waiting={cell.waiting}
      cell={{index: cell.index, pending: cell.waiting, generation: cell.source}}>
      <LibraryCard entry={entry} family={libraryKind} width={width} placeholderHeight={height} runtime={runtime} actions={actions}
        focusId={cell.focusId} onFocus={cell.onFocus} onBlur={cell.onBlur} selected={cell.selection}
        onSelect={cell.selection?.onEnter ?? startSelection} onCaptionLayout={onCaptionLayout} disabled={!visible}/>
    </FocusItem>,
  [actions, libraryKind, runtime, startSelection, visible]);
  const toolbar = <>{notice}<BrowseToolbar model={grid.model} labels={labels} onFilters={view.openFilters} filtersOpen={filters?.open}
    resultCount={grid.count} onQuickChange={destination.setQuick} onSortChange={grid.setSort} onReshuffle={grid.reshuffle}
    applied={grid.appliedChips} onRemoveFilter={grid.remove} onClearFilters={grid.clear}
    region={grid.toolbar} appliedRegion={grid.applied}
    save={view.saveControl ?? {canSave: view.canSave, onSave: view.save}}
    selection={grid.selected?.active && grid.selection?.render(path => path && <Artwork source={runtime.artwork(path)}/>)}/>
    {grid.data.status === 'error' && <StateView {...runtime.error(grid.data.error, destination.retry, 'library')}/>}</>;
  // On TV Jump to is the letter rail at the right, as on phones, not a toolbar chip and sheet.
  return <BrowseFrame testID="library-frame" header={header} toolbar={view.emptyState ? undefined : toolbar} filters={filters}
    alphabet={grid.alphabet && grid.data.positionIndex && grid.data.total !== undefined && <AlphabetRail positionIndex={grid.data.positionIndex}
      total={grid.data.total} firstVisible={grid.range.first} lastVisible={grid.range.last} testID="library-alphabet" focus={grid.alphabet} onJump={grid.onJump}/>}
    gridState={view.emptyState && {...view.emptyState, focus: view.pageState}}
    grid={<>
      {grid.filteredEmpty ? <FilteredEmpty onClearFilters={grid.clear} focus={grid.region}/>
        : <BrowseGrid gridRef={grid.grid} testID="library-grid" shape={grid.shape} region={grid.region} initialIndex={grid.initialIndex}
          collection={grid.collection} getKey={nativeLibraryEntryKey} selection={grid.selected}
          onVisibleRange={grid.onVisibleRange} onScrollOffset={grid.onScrollOffset} onItemFocus={grid.onItemFocus}
          renderItem={renderGridItem} renderNativeSlot={renderNativeSlot}/>}
    </>}/>;
}
