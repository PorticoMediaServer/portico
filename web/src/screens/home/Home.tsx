import {serverNow} from '@core/server-clock.ts';
import {homeLayout} from './layout';
import {Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode} from 'react';
import {defaultI18n, type I18n} from '@i18n';
import {useI18n} from '../../shell/i18n';
import {generatedCoverTint} from '@design';
import {HomeService, type HomeSnapshot} from '@core/home-service.ts';
import {hasHomeRowContent} from '@core/home.ts';
import type {HomeChannel, HomeDocument, HomeRow, HomeSeeAll, HomeSpotlight} from '@core/home.ts';
import type {ContentEntry} from '@core/library-content.ts';
import type {GuideChannel} from '@core/channel-guide.ts';
import {dependsOn, type FreshDocument} from '@core/freshness-hub.ts';
import {serverTextLabel} from '@core/presentation/server-text.ts';
import {homeChannelSelection, homeEntryCapabilities} from '@core/home-selection.ts';
import {homeContinuationCard, homeContinuationSource} from '@core/presentation/home-continuation.ts';
import {homeCollectionCaption} from '@core/presentation/home-spotlight.ts';
import {continueBookFacts} from '@core/presentation/continue-books.ts';
import {channelMonograms, type TimeEnvironment} from '@portico/client-core/kit-model';
import {wallClockText} from '@core/presentation/kit-model/channels.ts';
import type {FactPart} from '@core/presentation/kit-model/text.ts';
import {useFreshness, useRecovering} from '../../platform/freshness';
import {GeneratedCover, coverTitle} from '../../kit/artwork';
import {HeroFacts, HeroProgress, SelectionHero, useSelectionHero, type LayoutPlatform} from '../../kit/layout';
import {BrowseFrame} from '../../kit/frames';
import {Button} from '../../kit/controls';
import {Icon} from '../../kit/Icon';
import {CollectionBanner, LiveCard, PosterCard, RankedCard, ReadResumeCard, ResumeCard, SquareCard, WideCard, type CardSelection} from '../../kit/cards';
import {curateCardModel} from '@core/presentation/curated-metadata.ts';
import {HomeSkeleton, StateLayout, StateView} from '../../kit/states';
import {artworkDpr, heroBackdropPixels, type ShellArtwork} from '../../shell/artwork';
import {useShellWidth} from '../../shell/viewport';
import {currentHomeLive, homeCardModel, homeLiveDeadline, homeLiveDelay, homePlaybackTarget, HOME_LIVE_MIN_MS, type HomeLiveSchedule} from './model';
import {HomeHeroArtwork} from './HeroArtwork';
import {resolveHomeHeroCandidate, type HomeHeroSelectionRef, type WebHomeFocusCandidate} from './focus-candidate';
import {PagedShelf} from '../browse/PagedShelf';
import {cardScale, type ScreenAppearance} from '../browse/appearance';
import styles from './home.module.css';
import type {HomeCustomizationBindings} from './customization';
import {HomeCustomizeEntry} from './CustomizeEntry';
import type {MusicMixesBinding} from '../browse/music-mixes-binding';
import {MusicMixesRow} from '../browse/MusicMixesRow';
import {observeHomeIntersection, subscribePageVisibility} from './visibility';

export type HomeSelection = Readonly<{
  /** The canonical selection owner supplies its real bar and controls. */
  toolbar: ReactNode;
  card: (row: HomeRow, entry: ContentEntry) => CardSelection | undefined;
  channel: (row: HomeRow, channel: HomeChannel) => CardSelection | undefined;
  collection: (row: HomeRow) => CardSelection | undefined;
  registerWindow: (row: HomeRow, sectionOrder: number, first: number, last: number) => (() => void) | undefined;
  registerSpotlight: (spotlight: HomeSpotlight) => (() => void) | undefined;
  moreAvailable: (entry: ContentEntry) => boolean;
  moreExpanded: (row: HomeRow, entry: ContentEntry) => boolean;
}>;
export type HomeEffects = Readonly<{
  play: (entry: ContentEntry, target: ContentEntry) => Promise<void>;
  playChannel: (channel: GuideChannel) => Promise<void>;
  openEntry: (entry: ContentEntry) => void;
  /** Opens a book, comic or magazine in the reader at its saved place (Continue your books). */
  openReader?: (entry: ContentEntry) => void;
  /** Where opening an entry goes, as a link address; undefined when it is not a page (a radio seed). */
  entryHref?: (entry: ContentEntry) => string | undefined;
  openSeeAll: (target: HomeSeeAll) => void;
  openMore: (row: HomeRow, entry: ContentEntry, anchor: HTMLElement) => void;
  setMyList: (spotlight: HomeSpotlight) => Promise<void>;
  /** Toggles My List for any row-previewed Home entry (not limited to document.spotlight). */
  setEntryMyList?: (row: HomeRow, entry: ContentEntry) => Promise<void>;
  reportError: (error: unknown) => void;
  /** A short confirmation toast. */
  notify?: (message: string, action?: Readonly<{label: string; onAction: () => void}>) => void;
  openHome?: () => void;
}>;
export type HomeBindings = Readonly<{/** One quiet line above the rows, such as libraries that did not load. */notice?: ReactNode; service: HomeService; displayDocument?: FreshDocument; artwork: ShellArtwork; effects: HomeEffects; selection: HomeSelection; time: TimeEnvironment; reducedMotion: boolean; appearance?: ScreenAppearance; serverName?: string; customization?: HomeCustomizationBindings; musicMixes?: MusicMixesBinding; musicMixesMore?: ReactNode}>;
type HomePresentation = Pick<HomeBindings, 'artwork' | 'effects' | 'selection' | 'time' | 'reducedMotion' | 'appearance'>;
const pageSubscribe = (listener: () => void) => subscribePageVisibility(listener);
/** The frame draws a long hero title at the long lockup size; no shorter drawn rule decides it. */
export {HomeHeroArtwork, type HeroArtworkSlide, type HeroArtworkContext} from './HeroArtwork';

function useVisible() {
  const ref = useRef<HTMLDivElement>(null), [intersects, setIntersects] = useState(false);
  const foreground = useSyncExternalStore(pageSubscribe, () => document.visibilityState !== 'hidden', () => false);
  useEffect(() => {
    const target = ref.current; if (!target) return;
    return observeHomeIntersection(target, setIntersects);
  }, []);
  return {ref, visible: intersects && foreground};
}

function useHoverCapable() {
  const [capable, setCapable] = useState(() => typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(hover: hover) and (pointer: fine)').matches : false);
  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return;
    const media = globalThis.matchMedia('(hover: hover) and (pointer: fine)');
    const update = () => setCapable(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return capable;
}

export function HomeScreen(bindings: HomeBindings) {
  const {t} = useI18n() ?? defaultI18n;
  const service = bindings.service, {hub} = useFreshness(), display = bindings.displayDocument;
  if (!display) throw new Error('A shell Home display registration is required.');
  useEffect(() => {
    display.setOpen(true);
    if (service.getSnapshot().phase === 'idle') void service.load().catch(bindings.effects.reportError);
    return () => display.setOpen(false);
  }, [display, service, bindings.effects.reportError]);
  const actual = useSyncExternalStore(service.subscribe, service.getSnapshot), recovering = useRecovering(display);
  const snapshot: HomeSnapshot = recovering && actual.phase === 'error' ? {...actual, phase: 'loading', error: null} : actual;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer !== undefined) clearTimeout(timer); timer = undefined;
      if (globalThis.document.hidden || !hub.isActive()) return;
      timer = setTimeout(() => {timer = undefined; if (hub.isActive()) hub.note(dependsOn.clock('home-time')); schedule();}, 60000);
    };
    schedule(); globalThis.document.addEventListener('visibilitychange', schedule);
    return () => {if (timer !== undefined) clearTimeout(timer); globalThis.document.removeEventListener('visibilitychange', schedule);};
  }, [hub]);
  const refreshLive = useCallback(() => display.invalidate(), [display]);
  const {reportError} = bindings.effects;
  const onMore = useCallback((rowId: string) => { void service.more(rowId).catch(reportError); }, [service, reportError]);
  const [now, setNow] = useState(serverNow);
  const document = snapshot.document;
  const liveSchedule = useRef<HomeLiveSchedule>({streak: 0}), liveReadAt = useRef(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { liveReadAt.current = serverNow(); refreshLive(); };
    const update = () => {
      if (timer) clearTimeout(timer);
      if (globalThis.document.hidden) return;
      const time = serverNow(); setNow(time);
      // An expired live row is withdrawn at once (currentHomeLive) and re-read, but at most once
      // per HOME_LIVE_MIN_MS: a server whose expiry is past or barely ahead never loops Home.
      const expired = document?.rows.some(row => row.live && !currentHomeLive(row.live, time));
      if (expired && time - liveReadAt.current >= HOME_LIVE_MIN_MS) refresh();
      const deadline = document && (homeLiveDeadline(document.rows, time) ?? (expired ? time : undefined));
      if (deadline !== undefined) {
        const next = homeLiveDelay(deadline, time, liveSchedule.current);
        liveSchedule.current = next.schedule;
        timer = setTimeout(() => { setNow(serverNow()); refresh(); }, next.delayMs);
      }
    };
    update(); globalThis.document.addEventListener('visibilitychange', update);
    return () => { if (timer) clearTimeout(timer); globalThis.document.removeEventListener('visibilitychange', update); };
  }, [document, refreshLive]);
  const width = useShellWidth(), [started] = useState(Date.now), [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (snapshot.document) return;
    const timers = [300, 8000].map(delay => setTimeout(() => setElapsed(Date.now() - started), Math.max(0, delay - (Date.now() - started))));
    return () => timers.forEach(clearTimeout);
  }, [snapshot.document, started]);
  if (!document && snapshot.phase === 'error') return <StateLayout className={styles.home} title={t('next.states.pageFailed')} body={t('next.states.pageFailedBody')} icon="i-warn" tone="warning" contentStyle={{top: width >= 1024 ? 470 : 250}}
    primary={{id: 'retry', icon: width >= 1024 ? 'i-retry' : undefined, label: t('next.states.tryAgain'), onPress: () => { void service.retry().catch(bindings.effects.reportError); }}}
    secondary={{id: 'home', label: t('next.states.goHome'), onPress: bindings.effects.openHome ?? (() => {void service.retry().catch(bindings.effects.reportError);})}}/>;
  if (!document) return <HomeSkeleton elapsedMs={elapsed} thumbnails={false} window={{width, height: window.innerHeight, scrollTop: window.scrollY}}
    slowNotice={bindings.serverName ? <div className={styles.slowNotice} role="status"><span className={styles.waitingDot}/><span><b>{t('next.states.stillLoading')}</b>{' '}{t('next.states.slowConnection', {server: bindings.serverName})}</span></div> : undefined}/>;
  return <HomeView {...bindings} document={document} nowMs={now} refreshLive={refreshLive} onMore={onMore} />;
}

const noSubscription = () => () => {};
const noMore = () => {};
const noMixes = () => undefined;
const heroSelectionKey = (ref: HomeHeroSelectionRef) => ref.entryId;
export function HomeView({service, customization, document, nowMs, onMore, refreshLive, artwork, effects, selection, time, reducedMotion, appearance, musicMixes, musicMixesMore, notice}: HomeBindings & {document: HomeDocument; nowMs: number; onMore: (rowId: string) => void; refreshLive: () => void}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t;
  const locale = i18n === defaultI18n ? time.locale : i18n.region.formatLocale;
  const width = useShellWidth(), layout = useMemo(() => homeLayout(width), [width]), {platform, sizeClass} = layout;
  const heroPixels = heroBackdropPixels(width, platform, sizeClass);
  const hero = useVisible(), env = useMemo(() => ({t, locale}), [t, locale]);
  const hoverCapable = useHoverCapable();
  // Touch / phone (< 600px) renders the clean default hero without hover-linking or the 5-card strip.
  const interactiveHero = width >= 600;
  const lastInputRef = useRef<'keyboard' | 'pointer'>('keyboard');
  const heroSelection = useSelectionHero<HomeHeroSelectionRef>({
    getKey: heroSelectionKey,
    visible: hero.visible,
    interactive: interactiveHero,
    resetKey: service,
  });
  // The selection redraws Home on every hover or focus move, so rows only ever get these steady callbacks.
  const {hoverEnter, hoverLeave: onHeroHoverLeave, focus} = heroSelection;
  const rows = useMemo(() => document.rows.filter(row => !row.platforms || row.platforms.includes('web')), [document.rows]);
  const activeHero = useMemo(() => resolveHomeHeroCandidate(document, rows, heroSelection.selected, env, i18n), [document, rows, heroSelection.selected, env, i18n]);
  useEffect(() => {
    if (!hero.visible) return;
    const cleanups = document.spotlight.map(selection.registerSpotlight);
    return () => { for (const cleanup of cleanups) cleanup?.(); };
  }, [document.spotlight, hero.visible, selection]);
  const onHeroHoverEnter = useCallback((row: HomeRow, entry: ContentEntry) => {
    if (!interactiveHero || !hoverCapable) return;
    hoverEnter({rowId: row.id, entryId: entry.id});
  }, [hoverEnter, hoverCapable, interactiveHero]);
  const onHeroFocus = useCallback((row: HomeRow, entry: ContentEntry) => {
    if (!interactiveHero || lastInputRef.current === 'pointer') return;
    focus({rowId: row.id, entryId: entry.id});
  }, [focus, interactiveHero]);
  // A saved view's row the server deferred is read when it comes near the screen, and the read stops if it leaves.
  const near = useRef(new Set<string>());
  const onNear = useCallback((rowId: string, isNear: boolean) => {
    const set = near.current;
    if (set.has(rowId) === isNear) return;
    if (isNear) set.add(rowId); else set.delete(rowId);
    service.demand(set);
  }, [service]);
  useEffect(() => service.demand(near.current), [service, document]);
  const mixesAfter = rows.findIndex(row => row.id === 'listen_next');
  const mixes = musicMixes ? <MusicMixesRow binding={musicMixes} artwork={artwork} more={musicMixesMore} sizeClass={sizeClass}
    reducedMotion={appearance?.reducedMotion ?? reducedMotion} reportError={effects.reportError}/> : null;
  const play = (entry: ContentEntry, resume: ContentEntry) => {
    const target = homePlaybackTarget(entry, resume);
    if (target) void effects.play(entry, resume).catch(effects.reportError);
  };
  // A Home whose rows all came back empty (none deferred, no hero, no mixes) says so plainly, above
  // Customize Home, instead of leaving the customize button alone on a blank page.
  const anyContent = (list: readonly HomeRow[]): boolean => list.some(row => row.deferred || hasHomeRowContent(row) || anyContent(row.children ?? []));
  const mixesState = useSyncExternalStore(musicMixes?.subscribe ?? noSubscription, musicMixes?.getSnapshot ?? noMixes, musicMixes?.getSnapshot ?? noMixes);
  const mixesContent = !!mixesState && (mixesState.phase === 'loading' || mixesState.phase === 'ready' && mixesState.rows.length > 0);
  const empty = !activeHero && !mixesContent && !anyContent(rows);
  // Home on the library frame (`BrowseFrame`, `.home`): the selection-linked moderate hero and its row rhythm.
  return <div className={styles.home} data-home-document=""
    onKeyDownCapture={event => { if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') lastInputRef.current = 'keyboard'; }}
    onPointerDownCapture={() => { lastInputRef.current = 'pointer'; }}>
    <BrowseFrame hero={activeHero ? <div ref={hero.ref}><SelectionHero<WebHomeFocusCandidate> entry={activeHero} moderate platform={platform} sizeClass={sizeClass} visible={hero.visible} reducedMotion={appearance?.reducedMotion ?? reducedMotion}
      renderReason={slide => slide.reason}
      titleLink={slide => { const href = effects.entryHref?.(slide.entry); return href ? {href, open: () => effects.openEntry(slide.entry)} : undefined; }}
      logoSource={(slide, context) => slide.artwork.logoUrl ? artwork.foreground(slide.artwork.logoUrl, 500, 3, {group: 'home-hero-logo', order: context.index, priority: 'high', tier: 'small'}) : undefined}
      renderMetadata={slide => (slide.facts?.length || slide.progress !== undefined)
        ? <HeroFacts parts={slide.facts ?? []} platform={platform} sizeClass={sizeClass}>{slide.progress !== undefined && slide.remaining && <HeroProgress progress={slide.progress} remaining={slide.remaining}/>}</HeroFacts>
        : null}
      renderArtwork={(slide, context) => <HomeHeroArtwork slide={slide} context={context} platform={platform} artwork={artwork} appearance={appearance} heroPixels={heroPixels} />}
      renderActions={slide => {
        const watchlisted = homeEntryCapabilities(slide.entry, {platform: 'web', playbackAvailable: true, queueAvailable: true}).watchlisted;
        const canToggleMyList = watchlisted !== undefined && (Boolean(slide.row && effects.setEntryMyList) || Boolean(slide.spotlight));
        const toggleMyList = () => {
          const work = slide.row && effects.setEntryMyList
            ? effects.setEntryMyList(slide.row, slide.entry)
            : slide.spotlight
              ? effects.setMyList(slide.spotlight)
              : undefined;
          if (work) void work.catch(effects.reportError);
        };
        return <>
          {slide.primary && homePlaybackTarget(slide.entry, slide.primary.entry)
            ? <Button variant="primary" size="hero" phone={platform !== 'desktop'} icon="i-play" onClick={() => play(slide.entry, slide.primary!.entry)}>{t(slide.primary.label.key, slide.primary.label.params)}</Button>
            : slide.reading && effects.openReader
              ? <Button variant="primary" size="hero" phone={platform !== 'desktop'} icon="i-book" onClick={() => effects.openReader!(slide.entry)}>{t('next.home.resume')}</Button>
              : null}
          {canToggleMyList && <Button variant="glass" size="hero" phone={platform !== 'desktop'} icon={watchlisted ? 'i-check' : 'i-plus'} aria-pressed={watchlisted === true}
            aria-label={t(watchlisted ? 'next.home.removeMyList' : 'next.home.addMyList')}
            onClick={toggleMyList}>{t('next.home.myList')}</Button>}
          {platform === 'desktop' && <Button variant="glass" size="hero" icon="i-info" onClick={() => effects.openEntry(slide.entry)}>{t('next.controls.details')}</Button>}
        </>;
      }} /></div> : null}>
    {notice}
    {selection.toolbar}
      {rows.map((row, index) => <Fragment key={row.id}><HomeRowView focusScope={service} row={row} rowIndex={index} platform={platform} layout={layout} nowMs={nowMs} refreshLive={refreshLive} onMore={onMore} onNear={onNear}
        onHeroHoverEnter={onHeroHoverEnter} onHeroHoverLeave={onHeroHoverLeave} onHeroFocus={onHeroFocus}
        artwork={artwork} effects={effects} selection={selection} time={time} appearance={appearance} reducedMotion={appearance?.reducedMotion ?? reducedMotion} />{index === mixesAfter && mixes}</Fragment>)}
      {mixesAfter < 0 && mixes}
      {/* An empty Home is one block, icon, title, sentence and Customize Home right under it. */}
      {empty ? <div className={styles.emptyHome}>
        <StateView variant="page" className={styles.emptyState} icon="i-home" title={t('next.home.emptyTitle')} body={t('next.home.emptyBody')}/>
        {customization && <HomeCustomizeEntry service={service} binding={customization} inline/>}
      </div> : customization && <HomeCustomizeEntry service={service} binding={customization}/>}
  </BrowseFrame></div>;
}

type HomeHeroLinks = Readonly<{
  onHeroHoverEnter?: (row: HomeRow, entry: ContentEntry) => void;
  onHeroHoverLeave?: (entryId: string) => void;
  onHeroFocus?: (row: HomeRow, entry: ContentEntry) => void;
}>;
type HomeRowProps = HomePresentation & HomeHeroLinks & {focusScope: object; row: HomeRow; rowIndex: number; platform: LayoutPlatform; layout: ReturnType<typeof homeLayout>; nowMs: number; onMore: (rowId: string) => void; refreshLive: () => void};
/** How far ahead of the screen a deferred row is read, so its titles are there by the time it scrolls in. */
const NEAR_MARGIN = '800px 0px';
/** Memoised: a move across the cards of one row must not redraw every other row. */
const HomeRowView = memo(function HomeRowView({onNear, ...props}: HomeRowProps & {onNear: (rowId: string, near: boolean) => void}) {
  const {row, rowIndex, selection, refreshLive} = props;
  const interest = useVisible(), [range, setRange] = useState<readonly [number, number]>(props.row.collection ? [0, 0] : [-1, -1]);
  const onRange = useCallback((first: number, last: number) => setRange(before => before[0] === first && before[1] === last ? before : [first, last]), []);
  // Intersection can run after a suspended deadline timer. Use the actual clock
  // before both registration and rendering, even when the supplied tick is old.
  const nowMs = serverNow(), liveCurrent = !row.live || !!currentHomeLive(row.live, nowMs);
  useEffect(() => {
    if (!interest.visible) return;
    if (!liveCurrent) { refreshLive(); return; }
    return selection.registerWindow(row, rowIndex, range[0], range[1]);
  }, [interest.visible, liveCurrent, refreshLive, selection, row, rowIndex, range]);
  const deferred = !!row.deferred, rowId = row.id, slot = interest.ref;
  useEffect(() => {
    const target = slot.current; if (!deferred || !target) return;
    const stop = observeHomeIntersection(target, intersecting => onNear(rowId, intersecting), {rootMargin: NEAR_MARGIN});
    return () => { stop(); onNear(rowId, false); };
  }, [deferred, rowId, onNear, slot]);
  return <div ref={interest.ref} className={styles.rowSlot} data-home-row={props.row.id} data-deferred={deferred || undefined}><HomeRowContents {...props} nowMs={props.row.live ? nowMs : props.nowMs} onRange={onRange} /></div>;
});
function HomeRowContents({row, rowIndex, platform, layout, nowMs, onMore, onRange, focusScope, ...bindings}: HomeRowProps & {onRange: (first: number, last: number) => void}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t;
  const phone = platform !== 'desktop', more = () => onMore(row.id);
  // The On now row's drawn trailing link is "Guide", not "See all", and it stays visible
  // beside the heading instead of waiting for the row's hover.
  const guide = !phone && row.seeAll?.type === 'guide';
  const rawHeading = serverTextLabel(i18n, row.titleText, row.title);
  const heading = row.id === 'continue_books' && rawHeading === 'Continue your books' ? 'Continue Your Books' : rawHeading;
  const header = {heading,
    subtitle: !phone || ['on_now', 'listen_next', 'continue_listening'].includes(row.id) ? serverTextLabel(i18n, row.subtitleText) : undefined, platform, sizeClass: layout.sizeClass,
    actions: guide ? <button type="button" className={styles.rowGuide} onClick={() => bindings.effects.openSeeAll(row.seeAll!)}>{t('next.controls.guide')}<Icon name="i-right" size={18} /></button> : undefined,
    onSeeAll: row.seeAll && !guide && (!phone || !['continue', 'continue_books', 'community_watching'].includes(row.id)) ? () => bindings.effects.openSeeAll(row.seeAll!) : undefined};
  const wide = row.artworkShape === 'landscape', square = row.artworkShape === 'square';
  const ranked = row.id === 'community_watching' && !!row.period;
  const scale = cardScale(bindings.appearance);
  // The ranked slot is the number plus the poster less the drawn overlap:
  // 240px on desktop and 170px on phone (92+170-22 / 70+116-16), matching the frame slot.
  const books = row.id === 'continue_books';
  const bookHeight = (platform === 'desktop' ? 140 : 124) * scale;
  const cardWidth = (books ? (platform === 'desktop' ? 360 : 296) : ranked ? platform === 'desktop' ? 240 : 170 : wide ? layout.wide : square ? layout.square : layout.poster) * scale;
  const live = currentHomeLive(row.live, nowMs);
  if (row.live) {
    if (!live) return null;
    const marks = channelMonograms({kind: 'authoritative', channels: live.channels.map(({channel}) => ({sourceId: channel.sourceId, id: channel.id, mark: channel.mark}))});
    const liveWidth = (platform === 'desktop' ? 316 : 244) * scale, liveHeight = (platform === 'desktop' ? 178 : 140) * scale;
    return <PagedShelf {...header} focusScope={focusScope} items={live.channels} hasMore={!!row.nextCursor} continuation={row.nextCursor} onMore={more} cardWidth={liveWidth} artworkRatio={liveWidth / liveHeight} getKey={value => JSON.stringify([value.channel.sourceId, value.channel.id])} reducedMotion={bindings.reducedMotion}
      onVisibleRange={onRange}
      renderItem={(item, context) => <VisibleLive item={item} mark={marks.get(item.channel.sourceId)!.get(item.channel.id)!} nowMs={nowMs} order={rowIndex * 1000 + context.index} row={row} {...bindings} />} />;
  }
  if (row.collection) {
    return <VisibleCollection row={row} rowIndex={rowIndex} {...bindings} />;
  }
  // A deferred row draws its heading and the shelf's one pending card until its titles arrive (HomeService.demand).
  if (!row.entries.length && !row.deferred) return null;
  return <PagedShelf {...header} focusScope={focusScope} items={row.entries} hasMore={!!row.nextCursor || !!row.deferred} continuation={row.nextCursor} onMore={row.deferred ? noMore : more} cardWidth={cardWidth} artworkRatio={books ? cardWidth / bookHeight : ranked ? cardWidth / ((platform === 'desktop' ? 255 : 174) * scale) : wide ? 16 / 9 : square ? 1 : 2 / 3} getKey={entry => entry.id} reducedMotion={bindings.reducedMotion} onVisibleRange={onRange}
    onItemFocus={entry => bindings.onHeroFocus?.(row, entry)}
    renderItem={(entry, context) => books ? <VisibleBookCard entry={entry} row={row} rowIndex={rowIndex} index={context.index} {...bindings} /> : <VisibleCard entry={entry} row={row} rowIndex={rowIndex} index={context.index} layout={layout} {...bindings} />} />;
}

function VisibleCollection({row, rowIndex, artwork, effects, selection, time, appearance}: HomePresentation & {row: HomeRow; rowIndex: number}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t, locale = i18n === defaultI18n ? time.locale : i18n.region.formatLocale;
  const interest = useVisible(), width = useShellWidth(), dpr = artworkDpr(), collection = row.collection!;
  const open = () => effects.openSeeAll({type: 'collection', resourceId: collection.collection.id, libraryId: collection.collection.libraryId});
  return <div ref={interest.ref} className={styles.collection}><CollectionBanner model={{title: collection.collection.name, caption: []}} description={homeCollectionCaption(collection, {t, locale})[0]?.text} kindLabel={t('next.home.collection')} position="60% 30%"
    visible={interest.visible} arrivalDurationMs={240}
    selection={selection.collection(row)}
    artwork={appearance?.showBackdrops === false ? undefined : artwork.foreground(collection.backdropUrl, Math.min(1600, Math.round(Math.min(width, 1312) * 0.7 * dpr)), 16 / 9, {order: rowIndex * 1000, group: row.id})}
    covers={collection.members.slice(0, 4).flatMap((entry, index) => { const art = artwork.foreground(entry.posterUrl, 52 * dpr, 2 / 3, {order: rowIndex * 1000 + index, group: row.id}); return art ? [art] : []; })}
    actionLabel={t('next.home.openCollection')} actionVariant="glass" onAction={open} onNavigate={open} /></div>;
}

function VisibleCard({entry, row, rowIndex, index, layout, artwork, effects, selection, time, appearance, onHeroHoverEnter, onHeroHoverLeave}: HomePresentation & HomeHeroLinks & {entry: ContentEntry; row: HomeRow; rowIndex: number; index: number; layout: ReturnType<typeof homeLayout>}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t, locale = i18n === defaultI18n ? time.locale : i18n.region.formatLocale;
  const interest = useVisible(), wide = row.artworkShape === 'landscape', square = row.artworkShape === 'square';
  const scale = cardScale(appearance), width = (wide ? layout.wide : square ? layout.square : layout.poster) * scale;
  const resume = row.resumes?.find(value => value.entryId === entry.id)?.target ?? entry;
  const target = homePlaybackTarget(entry, resume);
  // A continuing listen or book draws the bar under its art and its continuation where the
  // author/artist line otherwise sits (Continue Listening and Continue your books alike).
  const ordinary = homeCardModel(wide ? resume : entry, wide, {t, locale});
  const model = square ? homeContinuationCard(row.id, ordinary, homeCardModel(homeContinuationSource(entry, resume), true, {t, locale})) : ordinary, continuing = model !== ordinary;
  const source = wide ? entry.backdropUrl ?? entry.posterUrl : entry.posterUrl;
  // The drawn ranked card carries the number and the title only.
  const ranked = row.id === 'community_watching' && !!row.period;
  const props = {model: ranked ? {...model, caption: []} : model, visible: interest.visible, arrivalDurationMs: 240, watched: entry.watched, isNew: entry.new, style: {width: '100%'},
    artwork: artwork.foreground(source, width * artworkDpr(), wide ? 16 / 9 : square ? 1 : 2 / 3, {order: rowIndex * 1000 + index, group: row.id}),
    // A title without artwork draws the generated cover with its title,
    // as browse cards do, never a bare initial.
    fallback: <GeneratedCover title={coverTitle(entry)} glyph={Array.from(coverTitle(entry).trim())[0] ?? ''} tint={generatedCoverTint(coverTitle(entry))} />,
    onNavigate: () => effects.openEntry(entry),
    onPlay: target ? () => { void effects.play(entry, resume).catch(effects.reportError); } : undefined,
    selection: selection.card(row, entry),
    onMore: selection.moreAvailable(entry) ? (anchor: HTMLButtonElement) => effects.openMore(row, entry, anchor) : undefined,
    moreExpanded: selection.moreExpanded(row, entry)};
  return <div ref={interest.ref} className={ranked ? styles.scaledRanked : undefined} style={ranked ? {'--home-card-scale': scale} as CSSProperties : undefined}
    onPointerEnter={event => { if (event.pointerType === 'mouse') onHeroHoverEnter?.(row, entry); }}
    onPointerLeave={event => { if (event.pointerType === 'mouse') onHeroHoverLeave?.(entry.id); }}>{ranked ? <RankedCard {...props} rank={row.start + index + 1} /> : wide ? <WideCard {...props} /> : square ? <SquareCard {...props} progressPlacement={continuing ? 'below' : 'edge'} variant={entry.kind === 'book' || entry.kind === 'audiobook_file' ? 'audiobook' : 'music'} /> : <PosterCard {...props} />}</div>;
}

/** Continue your books: every card is the Read lane's resume
 * card. A book, comic or magazine opens the reader at its saved place; an audiobook resumes in the
 * player. Tapping the card is the action, so it draws no play button. */
function VisibleBookCard({entry, row, rowIndex, index, artwork, effects, selection, time, onHeroHoverEnter, onHeroHoverLeave}: HomePresentation & HomeHeroLinks & {entry: ContentEntry; row: HomeRow; rowIndex: number; index: number}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t, locale = i18n === defaultI18n ? time.locale : i18n.region.formatLocale;
  const resume = row.resumes?.find(value => value.entryId === entry.id)?.target ?? entry;
  // An audiobook's chapter and time left follow the shared Home continuation rule.
  const interest = useVisible(), facts = continueBookFacts(entry, t, homeCardModel(homeContinuationSource(entry, resume), true, {t, locale})), rawTitle = entry.displayTitle ?? entry.title;
  const author = entry.author ?? (facts.reading ? undefined : entry.subtitle);
  const curated = curateCardModel({id: entry.id, title: rawTitle, caption: author ? [{id: 'author', text: author, role: 'identity' as const}] : [], detail: [], ...(facts.progress === undefined ? {} : {progress: facts.progress})}, entry, locale);
  const title = curated.title;
  const card = {model: curated,
    ...(facts.where ? {location: {id: 'where', text: facts.where, role: 'context' as const}} : {}),
    ...(facts.left ? {remaining: {id: 'left', text: facts.left, role: 'context' as const}} : {}),
    visible: interest.visible, arrivalDurationMs: 240, style: {width: '100%'},
    artwork: artwork.foreground(entry.posterUrl, (facts.shape === 'audiobook' ? 112 : 84) * artworkDpr(), facts.shape === 'audiobook' ? 1 : facts.shape === 'book' ? 2 / 3 : 3 / 4, {order: rowIndex * 1000 + index, group: row.id}),
    palette: generatedCoverTint(title),
    fallback: <GeneratedCover title={title} glyph={Array.from(title.trim())[0] ?? ''} tint={generatedCoverTint(title)} />,
    onNavigate: facts.reading ? () => effects.openReader ? effects.openReader(entry) : effects.openEntry(entry) : () => { void effects.play(entry, resume).catch(effects.reportError); },
    selection: selection.card(row, entry),
    onMore: selection.moreAvailable(entry) ? (anchor: HTMLButtonElement) => effects.openMore(row, entry, anchor) : undefined,
    moreExpanded: selection.moreExpanded(row, entry)};
  return <div ref={interest.ref}
    onPointerEnter={event => { if (event.pointerType === 'mouse') onHeroHoverEnter?.(row, entry); }}
    onPointerLeave={event => { if (event.pointerType === 'mouse') onHeroHoverLeave?.(entry.id); }}>{facts.reading ? <ReadResumeCard {...card} kind={facts.shape === 'audiobook' ? 'book' : facts.shape} /> : <ResumeCard {...card} />}</div>;
}

/** An On now card says one thing under the programme: when it ends ("Ends 4:30 PM"). The rest of the
 * programme's facts belong to the guide; on a card this narrow they were cut to "2:15 to 2:4…", "TV…". */
function onNowFacts(endMs: number | undefined, time: TimeEnvironment, t: I18n['t']): readonly FactPart[] {
  const end = endMs === undefined ? undefined : wallClockText(endMs, time);
  return end ? [{id: 'ends', role: 'context', text: t('next.watch.ends', {time: end})}] : [];
}

function VisibleLive({item, mark, nowMs, order, row, artwork, effects, time, selection, appearance}: HomePresentation & {item: HomeChannel; mark: Parameters<typeof LiveCard>[0]['channel']['mark']; nowMs: number; order: number; row: HomeRow}) {
  const i18n = useI18n() ?? defaultI18n, t = i18n.t;
  const liveTime: TimeEnvironment = i18n === defaultI18n ? time : {t, locale: i18n.region.formatLocale, timeZone: i18n.region.timeZone, hourCycle: i18n.region.hour12 === true ? 'h12' : i18n.region.hour12 === false ? 'h23' : undefined};
  const interest = useVisible(), width = useShellWidth(), {channel} = item;
  const programme = channel.programmes.find(item => Date.parse(item.start) <= nowMs && nowMs < Date.parse(item.end));
  const start = programme && Date.parse(programme.start), end = programme && Date.parse(programme.end);
  const current = () => !!currentHomeLive(row.live, serverNow()) && !!selection.channel(row, item);
  const play = () => { if (current()) void effects.playChannel(channel).catch(effects.reportError); };
  const canPlay = homeChannelSelection(item, {platform: 'web', playbackAvailable: true, queueAvailable: true}).capabilities.play;
  return <div ref={interest.ref}><LiveCard style={{width: '100%', height: (width >= 1024 ? 178 : 140) * cardScale(appearance)}} channel={{sourceId: channel.sourceId, id: channel.id, name: channel.name, number: channel.number, mark}}
    programme={programme ? {title: programme.title, facts: onNowFacts(end, liveTime, t), progress: start !== undefined && end !== undefined && end > start ? (nowMs - start) / (end - start) : undefined, live: programme.flags?.live === true, isNew: programme.flags?.new === true, premiere: programme.flags?.premiere === true} : undefined}
    visible={interest.visible} selection={selection.channel(row, item)} logo={artwork.foreground(channel.logoPath, 34 * artworkDpr(), 1, {group: row.id, order})} onNavigate={canPlay ? play : () => { if (current()) effects.openSeeAll({type: 'guide', sourceId: channel.sourceId}); }} onPlay={canPlay ? play : undefined} /></div>;
}
