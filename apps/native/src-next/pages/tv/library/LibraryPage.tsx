import React, {useCallback} from 'react';
import {BrowseFrame, type BrowseHeaderProps} from '../../../kit/frames';
import {BrowseGrid} from '../../../kit/frames/BrowseGrid';
import {BrowseToolbar, FilteredEmpty, LibrarySwitcher} from '../../../kit/browse';
import {AlphabetRail} from '../../../kit/layout';
import {LibraryCard} from '../../../kit/browse/LibraryCard';
import {LibraryShelf} from '../../../kit/browse/LibraryShelf';
import {useLibraryFrameFilters} from '../../../kit/browse/LibraryFilterFields';
import {StateView} from '../../../kit/states';
import {Artwork} from '../../../kit/artwork';
import {Banner} from '../../../kit/overlays';
import {FocusItem} from '../../../kit/focus';
import {MusicMixesRow} from '../../../kit/music/MusicMixesRow';
import {nativeLibraryEntryKey, useTVLibrary, useTVLibraryGrid, type LibraryProps} from '../../shared/library/useLibrary';

export function LibraryPage(props: LibraryProps) {
  const view = useTVLibrary(props), {state, active, t} = view;
  const {runtime, destination, actions, labels, owner, shelfSelection} = props;
  const filters = useLibraryFrameFilters({draft: view.filters, generation: view.generation, source: state, runtime, labels, owner, live: false});
  const header: BrowseHeaderProps = {title: state.library.name, tabs: view.tabs,
    switcher: <LibrarySwitcher libraries={view.choices} value={state.library.id} focusRegion={view.switcher}
      onValueChange={id => runtime.onDestination({kind: 'library', libraryId: id})}/>};
  const notice = view.summaryError && <Banner placement="inline" variant="notice" tone="warning" icon="i-alert"
    message={t('next.browse.librarySummariesUnavailable')} action={{label: t('next.states.tryAgain'), onPress: view.retrySummaries}}/>;
  if (state.collection && !view.failure) return <TVCatalogue {...props} view={view} header={header} filters={filters} notice={notice}/>;
  const loading = state.phase === 'loading' || state.phase === 'idle';
  const pageState = view.failure ?? view.emptyState;
  const shelfBar = shelfSelection?.render(path => path && <Artwork source={runtime.artwork(path)}/>);
  const mix = view.mix;
  const mixRow = mix && <MusicMixesRow port={mix.port} artwork={runtime.artwork} reportError={runtime.reportError}
    active={active.visible} focus={mix.focus} onCardFocus={mix.onCardFocus}/>;
  return <BrowseFrame testID="library-frame" header={header} notice={view.musicDiscover ? undefined : notice}
    toolbar={view.musicDiscover ? <>{notice}{shelfBar}</> : undefined}
    state={pageState ? {...pageState, focus: view.pageState} : loading ? {kind: 'loading'} : undefined}
    grid={loading && state.tab.shows !== 'rows'}>
    {!view.musicDiscover && shelfBar}
    {state.discover.error ? <StateView {...runtime.error(state.discover.error, destination.retry, 'library')}/> : null}
    {mix?.error !== undefined && <StateView {...runtime.error(mix.error, () => {void mix.port.load().catch(runtime.reportError);}, 'library')}/>}
    {view.discoverEmpty && <StateView title={view.discoverEmpty}/>}
    {!mix?.after && mixRow}
    {view.shelves.map(row => <React.Fragment key={row.id}>
      <LibraryShelf title={row.title} items={row.entries}
        shape={row.shape === 'landscape' ? 'wide' : row.shape ?? 'poster'} focus={row.focus} getKey={nativeLibraryEntryKey} onVisibleRange={row.onVisibleRange}
        renderItem={(entry, cell, width, onCaptionLayout) => {
          const selected = shelfSelection?.item(entry);
          return <LibraryCard entry={entry} family={state.library.kind} width={width} wide={row.shape === 'landscape'} runtime={runtime} actions={actions}
            focusId={cell.focusId} onFocus={() => {cell.onFocus(); view.rememberShelf(row.focus.id, cell.focusId ?? cell.id);}}
            onBlur={cell.onBlur} selected={selected} onSelect={selected?.onEnter} onCaptionLayout={onCaptionLayout} disabled={!active.visible}/>;
        }}/>
      {mix?.after === row.id && mixRow}
    </React.Fragment>)}
  </BrowseFrame>;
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
  // Owner, 20 Nov: on TV Jump to is the letter rail at the right, as on phones, not a toolbar chip and sheet.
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
