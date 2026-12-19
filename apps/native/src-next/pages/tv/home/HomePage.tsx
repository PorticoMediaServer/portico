import React, {useCallback, useRef, type ReactNode} from 'react';
import {heroSpec} from '@portico/design';
import {FocusItem, FocusRegion} from '../../../kit/focus';
import {BrowseFrame} from '../../../kit/frames';
import {HomeCard, HomeCardSlot, HomeCollectionCard, HomeCollectionRow, HomeHeroArt, HomeHeroFacts, HomeHeroReason,
  HomeLiveRow, HomePendingRow, HomeRemoteHint, HomeRowPlace, HomeWindow, type TVFocusHeroCandidate} from '../../../kit/home';
import {TVHomeCustomize, TVHomeRow} from '../../../kit/home/HomeTVParts';
import {Row, TVFocusHero, TVFocusHeroBackdrop, tvFocusHeroSpec, useTVFocusHero, type ArtworkRenderContext, type LayoutItemContext} from '../../../kit/layout';
import {Banner} from '../../../kit/overlays';
import {HomeSkeleton, LoadingPaint, StateView, TVHomeRecovery} from '../../../kit/states';
import {MusicMixesRow} from '../../../kit/music/MusicMixesRow';
import {homeCardText} from '../../../screens/home/model';
import {authorityKey} from '../../../shell/model';
import {useTVBackdropStage} from '../../../shell/tv-backdrop';
import {useTVHome, type TVHomeCandidate, type TVHomeProps} from '../../shared/home/useTVHome';
import {useTVHomeRecoveryView} from '../../shared/home/useTVHomeRecoveryView';

type HomeCardModel = ReturnType<ReturnType<typeof useTVHome>['rowModel']>['presentation']['cards'][number];
const homeCardKey = (item: HomeCardModel) => item.entry.id;

export function TVHomePage(props: TVHomeProps) {
  const {runtime, authority, active = true} = props, home = useTVHome(props), {t} = home;
  const renderers = useRef(new Map<string, {deps: readonly unknown[]; renderItem: (item: HomeCardModel, context: LayoutItemContext) => ReactNode}>());
  const stagedHero = useTVFocusHero<TVHomeCandidate>({
    focusedEntry: home.preview,
    fallbackEntry: home.candidates[0],
    repeating: home.repeating,
    resetKey: authorityKey(authority),
  });
  const stagedArtPath = home.document && !home.startModel.actionless && stagedHero
    ? (stagedHero.entry.backdropUrl ?? stagedHero.entry.stillUrl ?? stagedHero.entry.posterUrl)
    : undefined;
  const usesShellBackdrop = useTVBackdropStage('home', stagedArtPath ? {
    artPath: stagedArtPath,
    showBackdrops: home.showBackdrops,
    visible: home.heroVisible,
  } : undefined);
  const renderArtwork = useCallback((candidate: TVHomeCandidate, context: ArtworkRenderContext) => {
    const artPath = candidate.entry.backdropUrl ?? candidate.entry.stillUrl ?? candidate.entry.posterUrl;
    return <HomeHeroArt ambient={runtime.ambient(artPath)}
      picture={home.showBackdrops ? runtime.artwork(artPath) : undefined}
      context={context} width={home.width} height={tvFocusHeroSpec.backdropHeight} visible={home.visible}/>;
  }, [home.showBackdrops, home.visible, home.width, runtime]);
  const renderReason = useCallback((candidate: TVHomeCandidate) => {
    const caption = homeCardText(candidate.entry, true, runtime.text).caption;
    return caption.length ? <HomeHeroReason parts={caption} flush/> : null;
  }, [runtime.text]);
  const renderMetadata = useCallback((candidate: TVHomeCandidate) => (
    <HomeHeroFacts facts={candidate.facts ?? []} continuation={homeCardText(candidate.entry, true, runtime.text)}/>
  ), [runtime.text]);
  const renderHint = useCallback((candidate: TVHomeCandidate) => (
    <HomeRemoteHint resume={!!candidate.target?.progressSeconds}
      action={candidate.primaryAction === 'play' ? (candidate.target?.progressSeconds ? 'resume' : 'play') : candidate.primaryAction === 'navigate' ? 'details' : undefined}
      text={runtime.text}/>
  ), [runtime.text]);
  const handleBackdropError = useCallback((error: unknown, candidate: TVHomeCandidate) => {
    runtime.onArtworkError(error, candidate.entry);
  }, [runtime]);
  const mixes = runtime.mixes && <MusicMixesRow focusScope={`home:${authorityKey(authority)}.mixes`} port={runtime.mixes}
    artwork={runtime.artwork} reportError={runtime.reportError} title={t('music.mixesForYou')} onOpen={runtime.musicDiscover} active={active}
    onCardFocus={home.onMixesFocus} onLayout={home.onMixesLayout}
    focus={home.mixesRegion ? {id: home.mixesRegion.id, up: home.mixesRegion.edges.up!, down: home.mixesRegion.edges.down, left: home.ids.rail} : undefined}/>;
  if (!home.document) return home.recovery.visible && home.recovery.session
    ? <HomeRecovery session={home.recovery.session} onRetryNow={home.recovery.retryNow} onSwitchServer={home.recovery.switchServer}
      connectionFacts={runtime.connectionFacts}/>
    : home.snapshot.error ? <StateView {...runtime.error(home.snapshot.error, home.retry, 'home')}/>
    : <LoadingPaint ready={false} quietMs={0} skeleton={<HomeSkeleton elapsedMs={home.loadingElapsed} visible={home.visible}/>}/>;
  const notice = home.librariesUnavailable ? <Banner testID="home-libraries-unavailable" placement="inline" variant="notice" tone="warning" icon="i-alert"
    message={t('next.home.librariesUnavailable')} action={runtime.retryLibraries ? {label: t('next.states.tryAgain'), onPress: () => runtime.retryLibraries?.()} : undefined}/> : undefined;
  if (home.startModel.actionless) return <LoadingPaint ready immediate={home.cachedAtMount} skeleton={null}>
    {notice ? <BrowseFrame testID="home-frame" hero={null} notice={notice}/> : runtime.renderHomeEmpty()}{mixes}
  </LoadingPaint>;
  const backdrop = !usesShellBackdrop && stagedHero ? (
    <TVFocusHeroBackdrop testID={`${home.ids.surface('hero')}-backdrop`} entry={stagedHero}
      visible={home.visible && home.heroVisible} renderArtwork={renderArtwork}
      onArtworkError={handleBackdropError}/>
  ) : undefined;
  const pinnedHero = (
    <TVFocusHero testID={home.ids.surface('hero')} stage="home" entry={stagedHero}
      renderReason={renderReason} renderMetadata={renderMetadata} renderHint={renderHint}/>
  );
  return <LoadingPaint ready immediate={home.cachedAtMount} skeleton={null}>
    <BrowseFrame testID="home-frame" hero={null} backdrop={backdrop} pinnedHero={pinnedHero} notice={notice}
      scroll={home.scroll} onRowsLayout={event => home.setRowsTop(event.nativeEvent.layout.y)}
      onViewportLayout={event => home.setViewportHeight(event.nativeEvent.layout.height)}>
      {home.rows.map((row, index) => {
        const model = home.rowModel(index), {source} = model;
        if (!source) return null;
        if (!model.mounted) return <HomeRowPlace key={row.id} height={model.slotHeight}/>;
        const renderDeps = [runtime, row, model.itemWidth, model.itemHeight, index, model.shown, home.current] as const;
        let cached = renderers.current.get(row.id);
        if (!cached || renderDeps.some((value, at) => !Object.is(value, cached!.deps[at]))) {
          const grow = row.id === 'continue_books';
          cached = {
            deps: renderDeps,
            renderItem: (item, context) => <HomeCardSlot width={model.itemWidth} height={model.itemHeight} grow={grow} waiting={!!context.waiting}>
              <HomeCard runtime={runtime} row={row} entry={item.entry} rank={item.rank} context={context} width={model.itemWidth}
                rowIndex={index} visible={model.shown} preferred={false} current={home.current}/>
            </HomeCardSlot>,
          };
          renderers.current.set(row.id, cached);
        }
        const body = row.live ? <HomeLiveRow row={row} runtime={runtime} visible={model.shown} itemWidth={heroSpec.tvHome.channelWidth}
          onRange={model.onRange} onVisibleKeys={model.onVisibleKeys} onItemFocus={item => model.onItemFocus(JSON.stringify([item.channel.sourceId, item.channel.id]))}
          current={home.current} focus={model.focus} viewportWidth={home.width} tabletMedium={false}/>
          : row.collection ? <FocusRegion {...model.focus} id={model.focus?.id ?? home.ids.row(row.id)} orientation="horizontal" order={[home.ids.collection(row.collection)]}>
            <FocusItem focusId={home.ids.collection(row.collection)}><HomeCollectionRow width={home.width}>{width =>
              <HomeCollectionCard row={row} runtime={runtime} width={width} visible={model.shown} current={home.current}
                onFocus={() => model.onItemFocus(row.collection!.collection.id)}/>}</HomeCollectionRow></FocusItem>
          </FocusRegion> : <Row title={model.title} subtitle={model.subtitle} items={model.presentation.cards} getKey={homeCardKey}
            getFocusId={home.cardFocusId} focus={model.focus} initialViewportWidth={home.width} testID={home.ids.row(row.id)}
            itemWidth={model.itemWidth} itemHeight={model.itemHeight} growItems={row.id === 'continue_books'} captionHeight={model.captionHeight} selection={runtime.selection(row.id)}
            paging={model.paging} onVisibleRange={model.onRange} onVisibleKeys={model.onVisibleKeys} onSeeAll={model.seeAll}
            onRepeatingChange={home.setRepeating} onItemFocus={model.onCardFocus}
            renderItem={cached.renderItem}/>;
        return <HomeWindow key={row.id} runtime={runtime} row={source} sectionOrder={index} visible={model.shown}
          physicalIds={model.physicalIds} retainedIds={model.retainedIds} range={model.range}><TVHomeRow onLayout={model.onLayout}>{body}</TVHomeRow></HomeWindow>;
      })}
      {home.pendingRows.map(row => <HomePendingRow key={`pending:${row.id}`} row={row} labels={home.labels} viewportWidth={home.width}/>)}
      {mixes}
      <TVHomeCustomize focus={home.customizeRegion} label={t('home.customize.action')}
        onPress={home.customize} onFocus={home.onCustomizeFocus} onLayout={home.onCustomizeLayout} disabled={home.holdCustomize}/>
    </BrowseFrame>
  </LoadingPaint>;
}

/** states.html 5: Home's server failure, drawn by the kit from the recovery's facts. */
function HomeRecovery(props: Parameters<typeof useTVHomeRecoveryView>[0]) {
  const view = useTVHomeRecoveryView(props);
  return <TVHomeRecovery title={view.title} body={view.body} retry={view.retry} facts={view.facts} detailsOpen={view.detailsOpen}
    opener={view.opener} onRetryNow={view.retryNow} onSwitchServer={view.switchServer} onDetails={view.openDetails}
    onCloseDetails={view.closeDetails}/>;
}
