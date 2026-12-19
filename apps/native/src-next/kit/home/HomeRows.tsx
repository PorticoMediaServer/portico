import React, {useCallback, useEffect, useMemo, useRef, useSyncExternalStore} from 'react';
import {Text, View} from 'react-native';
import {serverNow} from '../../../../../packages/client-core/src/server-clock';
import {defaultI18n} from '../../../../../packages/i18n/src';
import type {HomeChannel, HomeRow} from '../../../../../packages/client-core/src/home';
import type {ContentEntry} from '../../../../../packages/client-core/src/library-content';
import {homeCollectionCaption, homeRowPresentation} from '../../../../../packages/client-core/src/presentation/home-spotlight';
import {homeContinuationCard, homeContinuationSource} from '../../../../../packages/client-core/src/presentation/home-continuation';
import {homeEntryCapabilities} from '../../../../../packages/client-core/src/home-selection';
import {serverTextLabel} from '../../../../../packages/client-core/src/presentation/server-text';
import {programmeFactParts, programmeTimeRange, type FactPart} from '../../../../../packages/client-core/src/presentation/kit-model';
import {continueBookFacts} from '../../../../../packages/client-core/src/presentation/continue-books';
import {ArtworkPlacementContext} from '../../platform/ArtworkPipeline';
import {ArtworkArrivalContext, generatedPoster} from '../artwork';
import {CollectionBanner, LiveCard, PosterCard, RankedCard, ReadResumeCard, ResumeCard, SquareCard, WideCard, type CardProps} from '../cards';
import {cardCaptionHeight, cardTitleLine} from '../cards/caption-metrics';
import {Row} from '../layout';
import {formatHumanIsoDatesInText, formatShelfHeading} from '../layout/cinematic';
import type {LayoutItemContext} from '../layout/types';
import {itemSelection} from '../layout/types';
import type {FocusRegionProps} from '../focus';
import {LoadingPaint, SkeletonBlock} from '../states';
import {textLines, useTheme, type Theme} from '../theme';
import {homeRowsSpec} from '@portico/design';
import type {TextStyle} from 'react-native';
import {homeActionDiagnostics} from '../../platform/home-action-diagnostics';
import type {NativeShellRuntime} from '../../shell/runtime';
import {homeCardText, homePlayTarget} from '../../../../../packages/client-core/src/presentation/home-card';

/** Home's rows, for the phone's Home page and the tablet and TV Home (`shell/HomeScreen`): the row cards, the live
 * row, the collection banner, the pending skeleton row and the row's window registration. Their sizes are the drawing's
 * (`homeRowsSpec` in packages/design); the medium window's type comes in from the form that draws it. */


/** A deferred row is real descriptor data, not a Home response: its title, shape and
 * policy are already known, while its preview is still being read. Skeletons stay
 * non-focusable, so focus only ever lands on a card that actually arrived. */
export function HomePendingRow({row, labels, viewportWidth}: {row: HomeRow; labels: Parameters<typeof serverTextLabel>[0]; viewportWidth: number}) {
  const theme = useTheme(), presentation = homeRowPresentation(row), title = serverTextLabel(labels, presentation.title);
  const wide = row.artworkShape === 'landscape', square = row.artworkShape === 'square';
  const width = wide ? theme.spec.card.width.wide[theme.column] : square ? theme.spec.card.width.square[theme.column] : theme.spec.card.width.poster[theme.column];
  const caption = homeRowsSpec.caption, height = wide ? width * 9 / 16 : square ? width + (theme.isTV ? caption.square.tv : caption.square.touch) : width * 1.5 + (theme.isTV ? cardCaptionHeight(theme, 2) : caption.poster.touch + cardTitleLine(theme));
  const gap = theme.isTV ? homeRowsSpec.pending.gap.tv : homeRowsSpec.pending.gap.touch, count = Math.max(1, Math.ceil(Math.max(0, viewportWidth - theme.gutter) / (width + gap)) + 1);
  const tvHeadingHeight = theme.isTV ? (theme.type.rowHeading.lineHeight ?? Math.ceil((theme.type.rowHeading.fontSize ?? 24) * 1.4)) : undefined;
  return <View testID={`home-pending-${row.id}`}>
    <View style={{paddingHorizontal: theme.gutter, marginBottom: theme.isTV ? homeRowsSpec.pending.headingMargin.tv : homeRowsSpec.pending.headingMargin.touch, ...(tvHeadingHeight !== undefined ? {height: tvHeadingHeight, overflow: 'hidden'} : {})}}><Text {...(theme.isTV ? textLines?.(1) : undefined)} style={[theme.type.rowHeading, {letterSpacing: (theme.type.rowHeading.fontSize ?? 18) * -0.025, color: theme.colors.text, includeFontPadding: false}]}>{formatShelfHeading(title)}</Text></View>
    <LoadingPaint ready={false} style={{height, flexGrow: 0, flexShrink: 0, flexBasis: 'auto'}} skeleton={<View style={{flexDirection: 'row', gap, paddingLeft: theme.gutter, overflow: 'hidden'}}>{Array.from({length: count}, (_, index) =>
      <SkeletonBlock key={index} width={width} height={height} radius={theme.isTV ? homeRowsSpec.pending.radius.tv : homeRowsSpec.pending.radius.touch} shine={index === 0}/>)}</View>}/>
  </View>;
}

export function HomeWindow({runtime, row, sectionOrder, visible, physicalIds, retainedIds, range, children}: {runtime: NativeShellRuntime; row: HomeRow; sectionOrder: number; visible: boolean; physicalIds?: readonly string[]; retainedIds?: readonly string[]; range?: {first: number; last: number; keys?: readonly string[]}; children: React.ReactNode}) {
  const {isTV} = useTheme(), rowId = row.id, latest = useRef({row, sectionOrder});
  latest.current = {row, sectionOrder};
  // Updating a measured range is not an unmount. Cleanup belongs only to this
  // row's lifetime; otherwise registration publishes recursively recreate it.
  useEffect(() => {
    if (isTV) return;
    runtime.setHomeWindow(row, sectionOrder, 0, Math.min(127, (row.live?.channels.length ?? row.entries.length) - 1), visible);
  }, [isTV, runtime, row, sectionOrder, visible]);
  useEffect(() => {
    if (!isTV) return;
    runtime.setHomeWindow(row, sectionOrder, range?.first ?? 0, range?.last ?? (row.collection ? 0 : -1), visible, physicalIds, retainedIds, range?.keys);
  }, [isTV, runtime, row, sectionOrder, visible, physicalIds, retainedIds, range]);
  // An unmount never throws (P2-74 E-tv-30); the runtime reports a registration failure itself.
  useEffect(() => () => {const current = latest.current; try {runtime.setHomeWindow(current.row, current.sectionOrder, 0, -1, false);} catch { /* reported by the runtime */ }}, [runtime, rowId]);
  return children;
}

const homeChannelKey = (item: HomeChannel) => JSON.stringify([item.channel.sourceId, item.channel.id]);
const homeChannelFocusId = (item: HomeChannel) => JSON.stringify(['channel', item.channel.sourceId, item.channel.id]);
const noPictureInPictureStore = () => () => {};
const noPictureInPictureValue = () => '';

export function HomeCard({runtime, row, entry, rank, context, width, rowIndex, visible, preferred, cardType, current}: {
  runtime: NativeShellRuntime; row: HomeRow; entry: ContentEntry; rank?: number; context: LayoutItemContext; width: number; rowIndex: number; visible: boolean; preferred: boolean; current: () => boolean;
  /** The medium window's card type (foldable.html 7, tablet.html 2), from the form that draws it. */
  cardType?: Readonly<{title: TextStyle; caption: TextStyle; titleMargin: number}>;
}) {
  const theme = useTheme(), anchor = useRef<View>(null), target = homePlayTarget(row, entry);
  // HM-4: Continue Listening (and Continue your books) draw the continuation from the row's own
  // resume target, as web does; native passed `ordinary` for Continue Listening.
  const resume = row.resumes?.find(value => value.entryId === entry.id)?.target ?? entry;
  const text = homeContinuationCard(row.id, homeCardText(entry, row.kind === 'continue', runtime.text), homeCardText(homeContinuationSource(entry, resume), true, runtime.text));
  // The admitted PiP fact only names the Continue row's own card when the same entry and a
  // current fence are playing; a matching title in a new or recommendation shelf stays quiet.
  // Only subscribe to playback updates for Continue rows so non-continue shelves never evaluate
  // selectors on every 250 ms playback progress tick.
  const continueRow = row.kind === 'continue';
  const playbackAdapter = continueRow ? runtime.playback : undefined;
  const subscribePiP = useMemo(
    () => (playbackAdapter ? (listener: () => void) => playbackAdapter.subscribe(listener) : noPictureInPictureStore),
    [playbackAdapter],
  );
  const getPictureInPicture = useMemo(
    () => (!playbackAdapter ? noPictureInPictureValue : () => {
      const playback = playbackAdapter.getSnapshot();
      if (playback?.pictureInPicture?.active !== true || !playback.fence || !playback.entry) return '';
      return playback.entry.kind === entry.kind && playback.entry.libraryId === entry.libraryId && playback.entry.id === entry.id
        ? runtime.text.t('next.player.playingInPictureInPicture') : '';
    }),
    [entry.id, entry.kind, entry.libraryId, playbackAdapter, runtime.text],
  );
  const pictureInPicture = useSyncExternalStore(subscribePiP, getPictureInPicture, noPictureInPictureValue);
  const cardText = pictureInPicture ? {...text, caption: [...text.caption, {id: 'picture-in-picture', text: pictureInPicture, role: 'status' as const}]} : text;
  const navigate = () => {if (current()) runtime.actions.navigate(entry);};
  const offers = homeEntryCapabilities(entry, {platform: theme.isTV ? 'tv' : 'phone-app', playbackAvailable: !!runtime.playback});
  const play = offers.playable && target?.playback ? () => {homeActionDiagnostics.action('home-card', 'primary-play'); if (current()) runtime.actions.play(entry, target.playback!);} : undefined;
  const actions = play && row.kind === 'continue' ? {primaryAction: 'play' as const, onPlay: play, onNavigate: navigate}
    : {primaryAction: 'navigate' as const, onNavigate: navigate, ...(play ? {onPlay: play} : {})};
  const rowSelection = runtime.selection(row.id);
  const menuOpen = rowSelection.isMenuOpen?.(entry.id);
  const props: CardProps = {...cardText, ...actions, width, visible, onFocus: context.onFocus, onBlur: context.onBlur, selection: context.selection, preferredFocus: preferred, testID: context.testID,
    ...(cardType ? {titleTextStyle: cardType.title, captionTextStyle: cardType.caption, titleMargin: cardType.titleMargin} : {}),
    menuAnchorRef: anchor, moreExpanded: menuOpen,
    accessibilityState: {expanded: !!menuOpen},
    onMore: () => {if (current()) runtime.actions.more(entry, row.id, anchor);}};
  const placement = useMemo(() => ({row: rowIndex + 1, column: context.index, group: row.id}), [rowIndex, context.index, row.id]);
  const art = runtime.artwork(row.artworkShape === 'landscape' ? entry.backdropUrl ?? entry.posterUrl : entry.posterUrl);
  if (row.id === 'continue_books') {
    // Continue your books (Q24): the Read lane's resume card. A book, comic or magazine opens
    // through the Reading entry; an audiobook resumes. Tapping is the action, so no play button.
    // An audiobook's chapter and time left follow the shared Home continuation rule (HM-4).
    const facts = continueBookFacts(entry, runtime.text.t, homeCardText(homeContinuationSource(entry, resume), true, runtime.text)), author = entry.author ?? (facts.reading ? undefined : entry.subtitle);
    const displayAuthor = author ? formatHumanIsoDatesInText(author, runtime.text.locale) : undefined;
    const card = {title: formatHumanIsoDatesInText(entry.displayTitle ?? entry.title, runtime.text.locale), caption: displayAuthor ? [{id: 'author', text: displayAuthor, role: 'identity' as const}] : [],
      detail: [...(facts.where ? [{id: 'where', text: facts.where, role: 'context' as const}] : []), ...(facts.left ? [{id: 'left', text: facts.left, role: 'context' as const}] : [])],
      progress: facts.progress, width, height: Math.round(booksCardSize(theme).height * (width / booksCardSize(theme).width)),
      visible, onFocus: context.onFocus, onBlur: context.onBlur, selection: context.selection, testID: context.testID, artwork: art,
      primaryAction: 'navigate' as const, onNavigate: !facts.reading && play ? play : navigate,
      // A book, comic or magazine to read has no Home menu (client-core homeEntrySelection), so its card offers no ⋯ or hold.
      menuAnchorRef: anchor, moreExpanded: menuOpen, onMore: facts.reading ? undefined : () => {if (current()) runtime.actions.more(entry, row.id, anchor);},
      artworkFallback: generatedPoster(entry.title, width)};
    return facts.reading ? <ReadResumeCard {...card} kind={facts.shape === 'magazine' ? 'periodical' : facts.shape === 'newspaper' ? 'newspaper' : 'book'}/> : <ResumeCard {...card}/>;
  }
  // BOOT-014: Home card art fades in over the approved 240 ms.
  return <ArtworkPlacementContext.Provider value={placement}><ArtworkArrivalContext.Provider value={240}>
    {rank ? <RankedCard {...props} rank={rank} artwork={art} isNew={entry.new} watched={entry.watched}/>
      : row.artworkShape === 'landscape' ? <WideCard {...props} artwork={art} progress={cardText.progress} watched={entry.watched}/>
      : row.artworkShape === 'square' ? <SquareCard {...props} artwork={art} progress={cardText.progress} watched={entry.watched} isNew={entry.new}/>
      : <PosterCard {...props} artwork={art} watched={entry.watched} isNew={entry.new} artworkFallback={generatedPoster(entry.title, width)}/>}
  </ArtworkArrivalContext.Provider></ArtworkPlacementContext.Provider>;
}

/** Tightened Continue Your Books card proportions so there is no hollow empty rectangle beside the cover. */
export function booksCardSize(theme: Theme) {
  return theme.isTV ? {width: 500, height: 196} : theme.platform === 'tablet' ? {width: 320, height: 152} : {width: 272, height: 138};
}

export function HomeCollectionCard({row, runtime, width, visible, current, onFocus}: {row: HomeRow; runtime: NativeShellRuntime; width: number; visible: boolean; current: () => boolean; onFocus: () => void}) {
  const anchor = useRef<View>(null), collection = row.collection!, t = runtime.text.t;
  return <CollectionBanner onFocus={onFocus} title={collection.collection.name} kindLabel={t('next.home.collection')}
    covers={collection.members.flatMap(entry => {const artwork = runtime.artwork(entry.posterUrl); return artwork ? [artwork] : [];})}
    body={homeCollectionCaption(collection, runtime.text)[0]?.text} width={width} backdrop={runtime.artwork(collection.backdropUrl)} ambient={runtime.ambient(collection.backdropUrl)} visible={visible}
    menuAnchorRef={anchor} moreExpanded={runtime.selection(row.id).isMenuOpen?.(collection.collection.id)} accessibilityState={{expanded: !!runtime.selection(row.id).isMenuOpen?.(collection.collection.id)}}
    selection={itemSelection(runtime.selection(row.id), collection.collection.id)} onMore={() => {if (current()) runtime.actions.collectionMore(collection, row.id, anchor);}}
    primaryAction="navigate" onNavigate={() => {if (current()) runtime.actions.openCollection(collection);}}/>;
}

export function HomeLiveRow({row, runtime, visible, itemWidth, onRange, onVisibleKeys, onItemFocus, current, focus, viewportWidth, tabletMedium, scrollMemory, headingStyle}: {row: HomeRow; runtime: NativeShellRuntime; visible: boolean; itemWidth: number; onRange: (first: number, last: number) => void; onVisibleKeys: (keys: readonly string[]) => void; onItemFocus: (item: HomeChannel) => void; current: () => boolean; focus?: Omit<FocusRegionProps, 'children' | 'order' | 'orientation'>; viewportWidth: number; tabletMedium: boolean; scrollMemory?: {offset: number};
  /** The medium window's row heading (foldable.html 7), from the form that draws it. */
  headingStyle?: TextStyle}) {
  const theme = useTheme(), live = row.live!, labels = {t: runtime.text.t, has: defaultI18n.has}, medium = theme.platform === 'tablet' && !theme.isTV, mediumGutter = tabletMedium ? homeRowsSpec.medium.gutter.uprightTablet : homeRowsSpec.medium.gutter.other;
  // Projection time, expiry and server-issued marks define the bounded row. No lineup scan.
  const observed = Date.parse(live.observedAt);
  const renderLiveCard = useCallback((item: HomeChannel, context: LayoutItemContext) =>
    <HomeChannelCard rowId={row.id} item={item} context={context} runtime={runtime} current={current} visible={visible} observed={observed} width={itemWidth}/>,
  [current, itemWidth, observed, row.id, runtime, visible]);
  if (serverNow() >= Date.parse(live.expiresAt)) return null;
  // The drawn live row carries its server-authored sub-line ("Synthetic Live TV").
  const subtitle = serverTextLabel(labels, row.subtitleText);
  // Only a phone draws the live row's sub-line ("Synthetic Live TV"); Row sets it in the phone's 13 px role.
  const rowSubtitle = subtitle && theme.layoutMode === 'phone' && theme.platform === 'phone' ? subtitle : undefined;
  // A row the app knows by id reads in the app's words ("Recently added", as a library's Discover, #4703); a server's
  // own titleText, or a row the app does not know, keeps the server's words.
  const title = serverTextLabel(labels, row.titleText ?? {key: `library.landing.${row.id}`, fallback: row.title}, row.title);
  return <Row title={title} subtitle={rowSubtitle} items={live.channels} getKey={homeChannelKey} getFocusId={homeChannelFocusId} focus={focus} initialViewportWidth={viewportWidth} scrollMemory={scrollMemory}
    itemWidth={itemWidth} itemHeight={theme.isTV ? 225 : theme.layoutMode === 'desktop' ? theme.spec.card.live.height.web : theme.spec.card.live.height.phone} selection={runtime.selection(row.id)} onVisibleRange={onRange} onVisibleKeys={onVisibleKeys} onItemFocus={onItemFocus}
    gutter={medium ? mediumGutter : undefined} rightGutter={medium ? mediumGutter : undefined} gap={medium ? homeRowsSpec.medium.gap : undefined} headingStyle={medium ? headingStyle : undefined}
    onSeeAll={row.seeAll ? () => {if (current()) runtime.actions.seeAll(row.seeAll!, title);} : undefined}
    renderItem={renderLiveCard}/>;
}

export function HomeChannelCard({rowId, item, context, runtime, current, visible, observed, width}: {rowId: string; item: HomeChannel; context: LayoutItemContext; runtime: NativeShellRuntime; current: () => boolean; visible: boolean; observed: number; width: number}) {
  const anchor = useRef<View>(null), channel = item.channel, programme = channel.programmes.find(value => Date.parse(value.start) <= observed && Date.parse(value.end) > observed);
  const parts: readonly FactPart[] = programme ? programmeFactParts({startMs: Date.parse(programme.start), endMs: Date.parse(programme.end), subtitle: programme.subtitle, flags: programme.flags, recording: !!programme.recordingId}, runtime.text, observed) : [];
  const range = programme && programmeTimeRange(Date.parse(programme.start), Date.parse(programme.end), runtime.text);
  // phone-app.html frame 2: on a phone the card says the channel's name (its number is in the mark) and when the
  // programme ends ("Ends 6:30 PM"), not the time left and the range. Tablet and TV keep their lines.
  const phone = useTheme().platform === 'phone';
  const ends: readonly FactPart[] = range ? [{id: 'ends', text: runtime.text.t('guide.ends', {time: range.end}), role: 'supplement'}] : [];
  return <LiveCard testID={context.testID} title={programme?.title ?? channel.name} channel={channel.name} number={phone ? undefined : channel.number} sourceName={phone ? undefined : item.source.name}
    mark={{id: channel.id, sourceId: channel.sourceId, ...channel.mark}} logo={runtime.artwork(channel.logoPath)} width={width} visible={visible}
    flags={parts.filter(part => part.role === 'status')} caption={phone ? ends : parts.filter(part => part.id === 'remaining')} range={phone ? undefined : range?.text}
    progress={programme ? (observed - Date.parse(programme.start)) / (Date.parse(programme.end) - Date.parse(programme.start)) : undefined}
    menuAnchorRef={anchor} moreExpanded={runtime.selection(rowId).isMenuOpen?.(JSON.stringify([item.channel.sourceId, item.channel.id]))} accessibilityState={{expanded: !!runtime.selection(rowId).isMenuOpen?.(JSON.stringify([item.channel.sourceId, item.channel.id]))}}
    primaryAction="navigate" onNavigate={() => {if (current()) runtime.actions.channel(item);}} onMore={() => {if (current()) runtime.actions.channelMore(item, anchor);}}
    onFocus={context.onFocus} onBlur={context.onBlur} selection={context.selection}/>;
}

