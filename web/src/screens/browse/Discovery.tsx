import {useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {defaultI18n} from '@i18n';
import {heroSpec} from '@design';
import type {LibraryContentService, ContentEntry, ContentRoute, ContentSection} from '@core/library-content.ts';
import type {TextEnvironment} from '@portico/client-core/kit-model';
import {useI18n} from '../../shell/i18n';
import type {ShellArtwork} from '../../shell/artwork';
import {HomeSkeleton, StateView} from '../../kit/states';
import {useLoadingClock} from '../detail/Loading';
import {Artwork} from '../../kit/artwork';
import {Button} from '../../kit/controls';
import {HomeHero} from '../../kit/frames';
import {HeroFacts, HeroProgress} from '../../kit/layout';
import {useShellWidth} from '../../shell/viewport';
import {BrowseContinueBookCard, BrowseEntryCard, type BrowseItemActions} from './EntryCard';
import {CatalogueSelectionEntry, type CatalogueDocumentSelection} from './document-selection';
import {useLibraryCardMenu} from './use-card-menu';
import type {ScreenContext} from '../detail/context';
import {SelectionCircle, SelectionHoldFeedback} from '../../kit/selection';
import {useCardHold} from '../../kit/cards/useCardHold';
import {Icon} from '../../kit/Icon';
import type {CardSelection} from '../../kit/cards';
import {useDiscoverySelection, discoveryEntries, discoverySections, type DiscoverySelectionInput} from './discovery-selection';
import {PagedShelf} from './PagedShelf';
import {discoveryHeading} from './discovery-heading';
import {isWideDiscoverSection, selectDiscoverHero, type DiscoverHeroCandidate} from './discover-hero';
import type {BrowsePresentation} from './Library';
import {browsePresentation, type ScreenAppearance} from './appearance';
import type {MusicMixesBinding} from './music-mixes-binding';
import {MusicMixesRow} from './MusicMixesRow';
import {HomeHeroArtwork} from '../home/HeroArtwork';
import {homeLayout} from '../home/layout';
import {observeHomeIntersection, subscribePageVisibility} from '../home/visibility';
import styles from './recent-tiles.module.css';

const pageSubscribe = (listener: () => void) => subscribePageVisibility(listener);
function useHeroVisible() {
  const ref = useRef<HTMLDivElement>(null), [intersects, setIntersects] = useState(true);
  const foreground = useSyncExternalStore(pageSubscribe, () => typeof document === 'undefined' || document.visibilityState !== 'hidden', () => true);
  useEffect(() => {
    const target = ref.current; if (!target) return;
    return observeHomeIntersection(target, setIntersects);
  }, []);
  return {ref, visible: intersects && foreground};
}

export type DiscoveryBindings = Readonly<{
  /** The screen's captured context: the title menu's effects, authority and currentness. */
  menuContext: ScreenContext;
  service: LibraryContentService; route: ContentRoute; artwork: ShellArtwork; env: TextEnvironment; appearance: BrowsePresentation; reducedMotion: boolean;
  preferences?: ScreenAppearance;
  musicMixes?: MusicMixesBinding;
  mixesTarget?: boolean;
  reportError: (error: unknown) => void;
  header: ReactNode; empty: ReactNode; selectionToolbar?: ReactNode;
  /** The pivot's own explicit selection authority; absent leaves its cards unselectable. */
  selectionInput?: Omit<DiscoverySelectionInput, 'service' | 'route'>;
  actions: (section: ContentSection, entry: ContentEntry, index: number) => BrowseItemActions;
  registerWindow?: (section: ContentSection, first: number, last: number) => void;
  onSeeAll: (section: ContentSection) => void;
  /** The album the viewer's own playback is playing now, from the shell runtime. */
  nowPlayingAlbumId?: string;
}>;
/** Sections and cursors are the authorized library projection, never a client-composed library scan. */
export function LibraryDiscoveryScreen({menuContext, service, route, header, empty, artwork, env: bindingEnv, appearance: base, preferences, reducedMotion, actions, registerWindow, selectionToolbar, selectionInput, onSeeAll, nowPlayingAlbumId, musicMixes, mixesTarget, reportError}: DiscoveryBindings) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t;
  const env = useMemo(() => i18n === defaultI18n ? bindingEnv : {t: i18n.t, locale: i18n.region.formatLocale}, [i18n, bindingEnv]);
  const appearance = browsePresentation(base, preferences);
  // The frame's library waits a quiet 300ms before its grid shapes, then keeps the real
  // elapsed clock so only a genuinely slow answer moves on at eight seconds.
  const elapsed = useLoadingClock();
  const snapshot = useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot), width = useShellWidth();
  const layout = homeLayout(width), {platform, sizeClass} = layout;
  const heroVisible = useHeroVisible();
  // The pivot's selection document is built once for this committed screen; the
  // shelves only ever offer their admitted, mounted rows.
  const selection = useDiscoverySelection(selectionInput ? {...selectionInput, service,
    route: {libraryId: route.libraryId, view: route.view, entityId: route.entityId}} : undefined);
  const routeKey = JSON.stringify(route);
  const selected = useRef<Readonly<{service: LibraryContentService; key: string}> | undefined>(undefined);
  useEffect(() => {
    if (selected.current?.service === service && selected.current.key === routeKey) return;
    selected.current = {service, key: routeKey};void service.select(route);
  }, [service, route, routeKey]);
  // The menu's admission port is stable for this service and route: it reads the
  // service's own current generation and exact admitted rows, so an opening keeps
  // its identity across renders and never survives a replaced projection.
  const routeLibraryId = route.libraryId, routeView = route.view ?? '', routeEntityId = route.entityId ?? '';
  const admission = useMemo(() => ({
    getSnapshot: () => ({queryRevision: service.getSnapshot().generation}),
    contains: (entry: ContentEntry) => {
      const current = service.getSnapshot(), projection = current.projection;
      if (!projection || current.phase !== 'ready') return false;
      const scope = projection.scope;
      if (scope.libraryId !== routeLibraryId || (scope.view ?? '') !== routeView || (scope.entityId ?? '') !== routeEntityId) return false;
      return discoveryEntries(current).some(candidate => candidate === entry);
    },
  }), [service, routeLibraryId, routeView, routeEntityId]);
  const {wrap: wrapCard, menu: cardMenu} = useLibraryCardMenu({admission, queryRevision: snapshot.generation, context: menuContext});
  // The real render order over the merged shelves: the music continuation first,
  // then the rest. A card's registration position is its offset in that order, so
  // base and appended sections never share a starting position.
  const merged = useMemo(() => discoverySections(snapshot), [snapshot]);
  const libraryKind = snapshot.projection?.scope.libraryKind ?? '';
  const recentSection = libraryKind === 'music' ? merged.find(section => section.id === 'recently_played') : undefined;
  const ordered = useMemo(() => recentSection ? [recentSection, ...merged.filter(section => section !== recentSection)] : merged, [recentSection, merged]);
  const heroCandidate = useMemo(() => route.view === 'discover' && snapshot.projection ? selectDiscoverHero(ordered, libraryKind, env, t) : undefined, [route.view, snapshot.projection, ordered, libraryKind, env, t]);
  const heroCandidates = useMemo<readonly DiscoverHeroCandidate[]>(() => heroCandidate ? [heroCandidate] : [], [heroCandidate]);
  // The library frame is already known while its sections fail to load; keep it and put the
  // failure and its retry in place of the sections.
  if (!snapshot.projection && snapshot.phase === 'error') return <>{header}<StateView variant="page" title={t('next.states.pageFailed')} body={t('next.states.pageFailedBody')}
    primary={{id: 'retry', label: t('next.states.tryAgain'), onPress: () => {void service.retry();}}}/></>;
  const orderBase = new Map<string, number>(); let offset = 0;
  for (const section of ordered) {orderBase.set(section.id, offset); offset += section.entries.length;}
  const dpr = globalThis.devicePixelRatio ?? 1;
  const heroPixels = Math.max(width, heroSpec.backdropWidth[platform === 'desktop' || sizeClass === 'medium' ? 'web' : 'phone']) * dpr;
  const heroAppearance = {showBackdrops: appearance.backdrops};
  const renderSection = (section: ContentSection) => {
      // Music's authored quick grid precedes Mixes on both web widths. Its entries
      // and scope come unchanged from this library's actual Discover projection.
      if (snapshot.projection!.scope.libraryKind === 'music' && section.id === 'recently_played')
        return <RecentTiles key={section.id} section={section} actions={actions} artwork={artwork} nowPlayingAlbumId={nowPlayingAlbumId}
          selection={selection} wrapCard={wrapCard} base={orderBase.get(section.id) ?? 0}/>;
      const square = snapshot.projection!.scope.libraryKind === 'music' || snapshot.projection!.scope.libraryKind === 'audiobook';
      // An audiobook library's Continue listening is the wide resume card from 600px up
      // (desktop-listen #books) and the square card with its time left on a phone (phone-app).
      const continuing = snapshot.projection!.scope.libraryKind === 'audiobook' && section.id === 'continue_listening', resume = continuing && width >= 600;
      const wide = !resume && isWideDiscoverSection(section, snapshot.projection!.scope.libraryKind);
      // Discover's rows are Home's rows (kit .card: 190 at 1440, 118 / square 132 on a phone; wide 316 / 296 / 262);
      // only the full grid keeps the frame's seven fluid columns.
      const rowWidth = layout[wide ? 'wide' : square ? 'square' : 'poster'] * (appearance.cardSize === 'small' ? .8 : appearance.cardSize === 'large' ? 1.2 : 1);
      const cardWidth = resume ? 368 : rowWidth, musicGenres = snapshot.projection!.scope.libraryKind === 'music' && section.id === 'genres';
      const shape = resume ? 368 / 140 : wide ? 16 / 9 : musicGenres ? cardWidth / 152 : square ? 1 : 2 / 3;
      return <PagedShelf key={section.id} focusScope={service} heading={discoveryHeading(section)}
        platform={platform} sizeClass={sizeClass} reducedMotion={preferences?.reducedMotion ?? reducedMotion} items={section.entries} getKey={entry => entry.id} cardWidth={cardWidth} artworkRatio={shape}
        hasMore={!!section.nextCursor} continuation={section.nextCursor} onMore={() => {void service.next(section.id);}} onSeeAll={section.seeAll ? () => onSeeAll(section) : undefined}
        onVisibleRange={registerWindow ? (first, last) => registerWindow(section, first, last) : undefined} renderItem={(entry, context) => <CatalogueSelectionEntry selection={selection} entry={entry} position={(orderBase.get(section.id) ?? 0) + context.index}>{cardSelection => {
          const cardActions = wrapCard({...actions(section, entry, context.index), ...(cardSelection ? {selection: cardSelection} : {})}, entry);
          return resume ? <BrowseContinueBookCard entry={entry} artwork={artwork} env={env} group={section.id} order={context.index} visible actions={cardActions}/>
            : <BrowseEntryCard entry={entry} artwork={artwork} env={env} width={cardWidth} continuing={continuing} wide={wide}
              group={section.id} order={context.index} visible family={snapshot.projection!.scope.libraryKind} backdrops={appearance.backdrops} actions={cardActions}/>;
        }}</CatalogueSelectionEntry>}/>;
    };
  const music = snapshot.projection?.scope.libraryKind === 'music';
  const recent = music ? merged.find(section => section.id === 'recently_played') : undefined;
  // J-29: an empty Discover tab takes the page's standard gutter, as its toolbar and every row do.
  const emptyBlock = <div className={styles.emptyState}>{empty}</div>;
  return <>{header}{selection?.toolbar ?? selectionToolbar}{!snapshot.projection ? <HomeSkeleton elapsedMs={elapsed} window={{width, height: typeof window !== 'undefined' ? window.innerHeight : 900, scrollTop: typeof window !== 'undefined' ? window.scrollY : 0}}/> : <>
    {heroCandidates.length > 0 && <div ref={heroVisible.ref} className={styles.discoverHero} data-discover-hero="">
      <HomeHero<DiscoverHeroCandidate> candidates={heroCandidates} visible={heroVisible.visible} reducedMotion={preferences?.reducedMotion ?? reducedMotion}
        renderReason={slide => slide.reason}
        logoSource={(slide, context) => slide.artwork.logoUrl ? artwork.foreground(slide.artwork.logoUrl, 920 * dpr, 3, {group: 'library-discover-hero-logo', order: context.index, priority: 'high'}) : undefined}
        renderMetadata={slide => slide.facts?.length || slide.progress !== undefined
          ? <HeroFacts parts={slide.facts ?? []} platform={platform} sizeClass={sizeClass} runtimeChip>{slide.progress !== undefined && slide.remaining && <HeroProgress progress={slide.progress} remaining={slide.remaining}/>}</HeroFacts>
          : null}
        renderArtwork={(slide, context) => <HomeHeroArtwork slide={slide} context={context} platform={platform} artwork={artwork} appearance={heroAppearance} heroPixels={heroPixels} group="library-discover-hero"/>}
        renderActions={slide => {
          const heroActions = actions(slide.section, slide.entry, slide.index);
          return <>
            {heroActions.onPlay && <Button variant="primary" size="hero" phone={platform !== 'desktop'} icon="i-play" onClick={heroActions.onPlay}>{slide.playLabel}</Button>}
            <Button variant={heroActions.onPlay ? 'glass' : 'primary'} size="hero" phone={platform !== 'desktop'} icon="i-info" onClick={heroActions.onOpen}>{t('next.controls.details')}</Button>
          </>;
        }}/>
    </div>}
    <div className={styles.rows} data-has-hero={heroCandidates.length > 0 ? '' : undefined}>
      {recent && renderSection(recent)}
      {music && musicMixes && <MusicMixesRow binding={musicMixes} artwork={artwork} target={mixesTarget} empty={snapshot.appended.length === 0 ? emptyBlock : undefined} reducedMotion={preferences?.reducedMotion ?? reducedMotion} reportError={reportError}/>}
      {snapshot.appended.length === 0 ? !musicMixes && emptyBlock : snapshot.appended.filter(section => section !== recent).map(renderSection)}
    </div>
  </>}{cardMenu}</>;
}
function RecentTiles({section, actions, artwork, nowPlayingAlbumId, selection, wrapCard, base}: {section: ContentSection; actions: DiscoveryBindings['actions']; artwork: ShellArtwork; nowPlayingAlbumId?: string;
  selection?: CatalogueDocumentSelection; wrapCard: (base: BrowseItemActions, entry: ContentEntry) => BrowseItemActions; base: number}) {
  const artSize = (useShellWidth() >= 1024 ? 76 : 52) * devicePixelRatio;
  const heading = discoveryHeading(section);
  return <section className={styles.section} aria-label={heading}>
    <header className={styles.heading}><h2>{heading}</h2></header>
    <div className={styles.grid} role="list">
      {section.entries.map((entry, index) => entry.kind === 'radio'
        ? <RecentTile key={entry.id} entry={entry} index={index} section={section} actions={actions} artwork={artwork} nowPlayingAlbumId={nowPlayingAlbumId} wrapCard={wrapCard} artSize={artSize}/>
        : <CatalogueSelectionEntry key={entry.id} selection={selection} entry={entry} position={base + index}>{cardSelection =>
          <RecentTile entry={entry} index={index} section={section} actions={actions} artwork={artwork} nowPlayingAlbumId={nowPlayingAlbumId} cardSelection={cardSelection} wrapCard={wrapCard} artSize={artSize}/>}</CatalogueSelectionEntry>)}
    </div>
  </section>;
}

/** One custom Recent tile. The circle, ⋯ and artwork are the drawn ones; the
 * shared hold gesture is added for touch and pen so a held tile opens the same
 * menu the card's long-press intent does, through wrapCard. */
function RecentTile({entry, index, section, actions, artwork, nowPlayingAlbumId, cardSelection, wrapCard, artSize}: {
  entry: ContentEntry; index: number; section: ContentSection; actions: DiscoveryBindings['actions']; artwork: ShellArtwork; nowPlayingAlbumId?: string;
  cardSelection?: CardSelection; wrapCard: (base: BrowseItemActions, entry: ContentEntry) => BrowseItemActions; artSize: number;
}) {
  // One wrapped action for this exact tile: the long-press routing lives in
  // wrapCard, and a new object per render would mint a new hold admission each
  // time. Same inputs, same object.
  const action = useMemo(() => wrapCard({...actions(section, entry, index), ...(cardSelection ? {selection: cardSelection} : {})}, entry),
    [actions, section, entry, index, cardSelection, wrapCard]);
  const hold = useCardHold({selection: action.selection, row: entry});
  const art = artwork.foreground(entry.posterUrl, artSize, 1), playing = entry.id === nowPlayingAlbumId, title = entry.kind === 'radio' ? defaultI18n.t('music.radioNamed', {name: entry.displayTitle ?? entry.title}) : entry.displayTitle ?? entry.title;
  return <div role="listitem" className={styles.item} data-selecting={cardSelection?.active || undefined} data-selected={cardSelection?.checked || undefined}>
    <button type="button" className={styles.tile} data-playing={playing || undefined} {...hold.handlers}
      onBlur={() => hold.cancel()}
      onKeyDown={event => { if (event.defaultPrevented || event.key !== 'Escape') return; hold.cancel(); if (action.selection?.active) { event.preventDefault(); event.stopPropagation(); action.selection.onExit(); } }}
      onClick={event => { if (hold.consumeClick()) {event.preventDefault(); return;} if (action.selection?.active) {action.selection.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'}); return;} action.onOpen(); }}>
      <span className={styles.art}>{art && <Artwork source={art} alt="" />}</span>
      <span className={styles.copy}><span className={styles.title}>{playing && <span className={styles.levels} role="img" aria-label={defaultI18n.t('next.browse.playing')}><i/><i/><i/></span>}{title}</span>
        <small className={styles.artist}>{entry.artist?.name ?? (entry.kind === 'radio' ? defaultI18n.t('music.radio') : undefined)}</small></span>
    </button>
    {cardSelection && <button type="button" className={styles.tileSelection} aria-label={defaultI18n.t('card.select', {title})} aria-pressed={cardSelection.checked}
      onClick={event => {event.stopPropagation(); cardSelection.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'});}}>
      <SelectionCircle interactive={false} selected={cardSelection.checked} selecting={cardSelection.active} accessibilityLabel={title} />
    </button>}
    {action.onMore && <button type="button" className={styles.tileMore} aria-label={defaultI18n.t('next.browse.moreFor', {title})} aria-haspopup="menu"
      onClick={event => action.onMore!(event.currentTarget)}><Icon name="i-more" size={18} /></button>}
    {hold.hold && <SelectionHoldFeedback active progress={hold.hold.progress} className={styles.holdFeedback} style={{left: hold.hold.x - 31, top: hold.hold.y - 31}} />}
  </div>;
}
