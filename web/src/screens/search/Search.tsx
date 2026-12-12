import {serverNow} from '@core/server-clock.ts';
import {useScreenIdentity} from '../detail/context';
import {generatedCoverTint} from '@design';
import {useCardInteractionAdmission} from '../../kit/cards/use-interaction-admission';
import type {SearchSelection} from './selection';
import {SelectionCircle} from '../../kit/selection';
import {t as fallbackT, locale as fallbackLocale} from '../detail/text';
import {createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent} from 'react';
import {preferenceValue} from '@core/preferences.ts';
import {searchDependencies, searchQueryProblem, type SearchEntry, type SearchGroup, type SearchGroupResult} from '@core/search.ts';
import {SEARCH_CHIPS, searchChipOffered, searchGroupLabel} from '@core/presentation/search-model.ts';
import {Button, Chip, TextField} from '../../kit/controls';
import {useSelectionRangePreview, type CardSelection, type CardSelectionIntent, PosterCard, SquareCard, CircleCard, EpisodeTile, GenreTile, LiveCard, CoverCard} from '../../kit/cards';
import {useCardHold} from '../../kit/cards/useCardHold';
import {Artwork} from '../../kit/artwork';
import {WindowedGrid} from '../../kit/layout';
import {Skeleton} from '../../kit/states';
import {Banner} from '../../kit/overlays';
import {SearchResultStatus} from './SearchResultStatus';
import {searchResultCount} from './result-status';
import {SearchFrame} from '../../kit/frames';
import {WaitingNotice} from '../../kit/shell';
import {entryCard} from '../detail/model';
import {useFreshDocument, useQuery} from '../../platform/freshness';
import {Icon} from '../../kit/Icon';
import type {SearchBindings} from './bindings';
import type {SearchOnNowCard} from './on-now';
import {appendedWindow} from './window';
import styles from './search.module.css';
import {TopResult} from './TopResult';
import {artistAlbumArt} from './artist-art';
import {runScreenCommand} from '../detail/context';
import {useLoadingClock} from '../detail/Loading';
import {ScreenProblem} from '../detail/ScreenProblem';
import {useShellWidth} from '../../shell/viewport';
import {useTitleMenu, type TitleMenuSubject} from '../../shell/title-menu';
import {ResultRow, SearchHistory} from '../../kit/search';
import {nowNext} from '@core/guide/index.ts';
import {channelTint, nameInitials, type FactPart} from '@portico/client-core/kit-model';
import {clockText, durationText} from '@core/presentation/kit-model/text.ts';
import {defaultI18n, type I18n} from '@i18n';
import {useI18n} from '../../shell/i18n';
import {formatSignalText, musicFormatBadges} from '@core/music-signal.ts';
import {AllResultsRow} from './AllResultsRow';
import {entryPlayable} from '@core/library-content.ts';

type ChipId = SearchGroup | 'all';
const keyOf = (entry: SearchEntry) => JSON.stringify(['libraryId' in entry ? entry.libraryId : '', entry.kind, entry.id]);
const groupOrder = new Map<string, number>(SEARCH_CHIPS.map((chip, index) => [chip.id, index]));
type SearchText = Readonly<{t: I18n['t']; locale: string; number: I18n['number']; timeZone?: string}>;
function useSearchI18n(): SearchText {
  const live = useI18n();
  if (live) return {t: live.t, locale: live.region.formatLocale, number: live.number, timeZone: live.region.timeZone};
  return {t: fallbackT, locale: fallbackLocale() ?? 'en-US', number: defaultI18n.number, timeZone: defaultI18n.region?.timeZone};
}
const searchTimezone = (text: SearchText) => text.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const onNowTime = (at: number, text: SearchText) => new Intl.DateTimeFormat(text.locale, {hour: 'numeric', minute: '2-digit', timeZone: searchTimezone(text)}).format(new Date(at));
function onNowProgramme(card: SearchOnNowCard, now: number, text: SearchText) {
  const current = nowNext(card.programmes, now), programme = current.now;
  if (!programme) return {title: text.t('guide.noInformation'), facts: [] as readonly FactPart[]};
  const facts: FactPart[] = [];
  if (programme.subtitle) facts.push({id: 'programme-subtitle', role: 'context', text: programme.subtitle});
  facts.push({id: 'ends', role: 'context', text: text.t('guide.ends', {time: onNowTime(programme.end, text)})});
  return {title: programme.title, facts, progress: current.progress, live: programme.flags?.live === true};
}
/** The settled search the address holds: what Back and a link return to. */
export type SearchAddress = Readonly<{q: string; group?: SearchGroup}>;
export type SearchScreenProps = {binding: SearchBindings; selection?: SearchSelection; address?: SearchAddress; onSettle?: (address: SearchAddress) => void; onOpenLive?: (sourceId?: string) => void};
const NO_ADDRESS: SearchAddress = {q: ''};

export function SearchScreen({binding, selection, address = NO_ADDRESS, onSettle, onOpenLive}: SearchScreenProps) {
  const searchI18n = useSearchI18n(), {t, locale: formatLocale} = searchI18n;
  useSyncExternalStore(selection?.subscribe ?? noSelectionSubscription, selection?.getSnapshot ?? noSelectionSnapshot, selection?.getSnapshot ?? noSelectionSnapshot);
  const selectionEpoch = selection?.epoch();
  const compact = useShellWidth() < 600;
  const {service, context} = binding;
  useScreenIdentity(context);
  const titleMenu = useTitleMenu(context);
  const snapshot = useSyncExternalStore(binding.results.subscribe, binding.results.getSnapshot, binding.results.getSnapshot);
  useFreshDocument(searchDependencies(), refresh => service.revalidate(refresh), () => service.getSnapshot().phase === 'ready');
  const preferences = useSyncExternalStore(context.preferences.subscribe, context.preferences.getSnapshot, context.preferences.getSnapshot);
  const [text, setText] = useState(address.q), [chip, setChip] = useState<ChipId>(address.group ?? 'all');
  const [clearFailed, setClearFailed] = useState(false), historyPending = useRef(false);
  const [now, setNow] = useState(() => serverNow());
  const genres = useSyncExternalStore(binding.genres.subscribe, binding.genres.getSnapshot, binding.genres.getSnapshot);
  const onNow = useSyncExternalStore(binding.onNow.subscribe, binding.onNow.getSnapshot, binding.onNow.getSnapshot);
  const input = useRef<HTMLInputElement>(null), results = useRef<HTMLDivElement>(null), committed = useRef('');
  const group = chip === 'all' ? undefined : chip, problem = searchQueryProblem(text);
  const remember = preferences.effective['search.rememberHistory'] === true;
  // Recent searches from the viewer's cache; a search the server records reads them again.
  const history = useQuery({...binding.history, enabled: remember});
  const recent = remember && history.data ? history.data.entries.slice(0, 8).map(item => item.q) : [];
  // The address this screen last settled on. Another address (Back, a link) replaces what is typed.
  const settled = useRef<SearchAddress>(address), asked = useRef<string | undefined>(undefined), debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (address.q === settled.current.q && address.group === settled.current.group) return;
    settled.current = {q: address.q, ...(address.group ? {group: address.group} : {})}; setText(address.q); setChip(address.group ?? 'all');
  }, [address.q, address.group]);
  const submit = (record = false) => {
    if (!context.isCurrent()) return;
    if (debounce.current !== undefined) { clearTimeout(debounce.current); debounce.current = undefined; }
    const next: SearchAddress = {q: problem ? '' : text.trim(), ...(group ? {group} : {})};
    asked.current = JSON.stringify([next.q, next.group]);
    if (next.q !== settled.current.q || next.group !== settled.current.group) {
      settled.current = next;
      onSettle?.(next);
    }
    void binding.select(next.q, {...(group ? {group} : {}), ...(record && remember ? {record: true} : {})}).catch(context.effects.reportError);
  };
  useEffect(() => {
    if (snapshot.query?.q === text.trim() && snapshot.query?.group === group) return;
    const next: SearchAddress = {q: problem ? '' : text.trim(), ...(group ? {group} : {})}, key = JSON.stringify([next.q, next.group]);
    // Asked already (a query too short to search stays unasked by the service): nothing to do.
    if (asked.current === key) return;
    const run = () => { asked.current = key; settled.current = next; onSettle?.(next); void binding.select(next.q, group ? {group} : {}).catch(context.effects.reportError); };
    // The search the address already holds (opened by a link, or Back) is shown at once.
    if (next.q === address.q && next.group === address.group) { run(); return; }
    // Withdraw the old query immediately, including during the debounce.
    asked.current = undefined; service.cancel();
    const timer = setTimeout(() => { debounce.current = undefined; run(); }, 260);
    debounce.current = timer;
    return () => { clearTimeout(timer); if (debounce.current === timer) debounce.current = undefined; };
  }, [binding, service, text, group, problem, context.effects.reportError, snapshot.query?.q, snapshot.query?.group, address.q, address.group, onSettle]);
  useEffect(() => { input.current?.focus(); }, [binding]);
  useEffect(() => {
    if (text.trim() || context.identity?.liveAvailable !== true) return;
    if (binding.onNow.getSnapshot().phase === 'idle') void binding.onNow.load().catch(() => {});
  }, [binding, context.identity?.liveAvailable, text]);
  useEffect(() => {
    if (text.trim()) return;
    const timer = setInterval(() => setNow(serverNow()), 30_000);
    return () => clearInterval(timer);
  }, [text]);
  const commit = () => { if (remember && text.trim() && !problem && committed.current !== text.trim()) { committed.current = text.trim(); submit(true); } };
  // One erase at a time; the cache holds the server's answer.
  const eraseRecent = (erase: () => Promise<void>) => {
    if (!context.isCurrent() || historyPending.current) return;
    historyPending.current = true;
    void erase().then(() => setClearFailed(false), () => { if (context.isCurrent()) setClearFailed(true); })
      .finally(() => { historyPending.current = false; });
  };
  const removeRecent = recent.length ? (query: string) => { if (recent.includes(query)) eraseRecent(() => binding.removeRecent(query)); } : undefined;
  const clearRecentHistory = recent.length ? () => eraseRecent(() => binding.clearRecent()) : undefined;
  const showing = snapshot.data?.query.q === text.trim() && snapshot.data.query.group === (group ?? '') ? snapshot.data : null;
  const groups = showing ? snapshot.groups : [], top = showing && !group && !selection?.isActive() ? showing.topResult : undefined;
  // Frame 4: a photo-less artist's circle is cut from one of their own albums in this answer.
  const topAlbumArt = top ? artistAlbumArt(top.entry, groups) : undefined;
  useLayoutEffect(() => {if (selection && top?.entry && 'libraryId' in top.entry) return selection.register(top.entry, -1);}, [selection, top?.entry, selectionEpoch, snapshot.generation]);
  const failed = groups.filter(value => value.status === 'error');
  const size = preferenceValue<number>(preferences, 'appearance.cardSizePercent') / 100;
  const empty = showing && groups.every(value => value.status === 'success' && !value.items.length && !value.nextCursor);
  // A filtered/unreadable page can contain no drawable entries while still offering
  // a real continuation. Keep its pending row in the shared authored chip order.
  const allRows = groups.filter(value => value.items.length > 0 || value.status === 'success' && !!value.nextCursor)
    .sort((left, right) => (groupOrder.get(left.id) ?? 99) - (groupOrder.get(right.id) ?? 99));
  // The frame's "Browse instead" is the same genre browsing as the empty page, so the
  // tiles load for an empty answer too.
  useEffect(() => {
    if (text.trim() && !empty) return;
    if (binding.genres.getSnapshot().phase === 'idle') void binding.genres.load().catch(() => {});
  }, [binding, text, empty]);
  const recentBlock = <SearchHistory compact={compact} title={t('web.search.recent')} clear={{label: t('web.search.clearRecent'), onPress: () => {clearRecentHistory?.();}}}
    items={recent.map(query => ({query, onPress: () => {if (context.isCurrent()) {setText(query);setChip('all');committed.current = '';}},
      ...(removeRecent ? {remove: {label: t('web.search.removeRecent', {query}), onPress: () => removeRecent(query)}} : {})}))}/>;
  const videoKinds = new Intl.ListFormat(formatLocale, {style: 'long', type: 'conjunction'}).format([
    t('web.libraryKind.plural', {kind: 'movie'}), t('web.libraryKind.plural', {kind: 'tv'}), t('web.libraryKind.plural', {kind: 'anime'})]);
  const liveSourceCount = new Set(onNow.cards.map(card => card.channel.sourceId)).size;
  const genreTiles = <div className={styles.genres}>{genres.genres.flatMap((genre, index) => {
    const art = genre.backdrop ? context.artwork.foreground(genre.backdrop.path, 632, 16 / 9, {group: 'search-genres', order: index}) : undefined;
    if (!art && !genres.all) return [];
    return [<GenreTile key={genre.value} variant="video" context="search" artwork={art} visible
      model={{title: genre.label, caption: [{id: 'count', role: 'supplement', text: t('next.selection.titles', {count: genre.count})}]}}
      onNavigate={() => runScreenCommand(context, () => {const browse = context.effects.openBrowse;if (browse) browse(binding.genres.browseTarget(genre));})} />];
  })}</div>;
  const allGenres = !genres.all && <Button variant="text" size="small" icon="i-right" iconSize={18} className={`${styles.trailingLink} ${styles.allGenresLink}`}
    onClick={() => runScreenCommand(context, () => binding.genres.showAll(genres))}>{t('next.search.allGenres')}</Button>;
  const nextGenres = genres.all && genres.canContinue && <Button variant="glass" size="small" onClick={() => runScreenCommand(context, () => {
    if (binding.genres.getSnapshot() === genres) return binding.genres.next();
  })}>{t('web.pager.next')}</Button>;
  const genreSection = genres.phase === 'ready' && (genres.hasGenres || genres.genres.length > 0 || genres.canContinue) && <section className={styles.emptySection} aria-labelledby="search-genres">
    <header><h2 id="search-genres">{t('next.search.browseByGenre')}</h2><span>{videoKinds}</span>{allGenres}</header>{genreTiles}{nextGenres}</section>;
  // Frame 5: a no-match answer keeps the same genre browsing, so it is not a dead end.
  const browseInstead = genres.phase === 'ready' && (genres.hasGenres || genres.genres.length > 0 || genres.canContinue) && <section className={styles.emptySection} aria-labelledby="search-browse-instead">
    <header><h2 id="search-browse-instead">{t('next.search.browseInstead')}</h2>{allGenres}</header>{genreTiles}{nextGenres}</section>;
  const beforeTyping = <div className={styles.empty}>
    {recentBlock}
    {genreSection}
    {context.identity?.liveAvailable === true && onNow.phase === 'ready' && onNow.cards.length > 0 && <section className={styles.emptySection} aria-labelledby="search-on-now">
      <header><h2 id="search-on-now">{t('next.home.onNow')}</h2><span>{onNow.sourceNames.length ? onNow.sourceNames.join(', ') : t('next.live.sources', {count: liveSourceCount})}</span>
        <Button variant="text" size="small" className={styles.trailingLink} icon="i-right" disabled={!onOpenLive} onClick={() => onOpenLive?.()}>{t('next.controls.guide')}</Button></header>
      <div className={styles.lives}>{onNow.cards.map(card => {
        // Match Live On Now: a channel without an explicit mark draws its initials ("MC") and stable tint, never an empty box.
        const mark = card.channel.mark ?? {text: nameInitials(card.channel.name) || card.channel.number || '', seed: `${card.channel.sourceId}:${card.channel.id}`};
        return <LiveCard key={card.channel.sourceId + ':' + card.channel.id}
          channel={{sourceId: card.channel.sourceId, id: card.channel.id, name: card.channel.name, ...(card.channel.number !== undefined ? {number: card.channel.number} : {}),
            mark: {...mark, sourceId: card.channel.sourceId, id: card.channel.id}}}
          tint={channelTint(mark.seed)}
          logo={card.channel.logoUrl ? context.artwork.foreground(card.channel.logoUrl, 68, 1) : undefined}
          programme={onNowProgramme(card, now, searchI18n)} onNavigate={() => onOpenLive?.(card.channel.sourceId)} />;
      })}</div>
    </section>}
  </div>;
  const searching = !!text.trim(), selecting = !!selection?.isActive();
  const chips = searching && !(empty && !group) && SEARCH_CHIPS.map(value => {
    const result = groups.find(item => item.id === value.id) ?? binding.summary().find(item => item.id === value.id);
    if (!searchChipOffered(value.id, showing?.capabilities)) return null;
    const off = value.id !== 'all' && result?.status === 'success' && result.totalCountExact && result.totalCount === 0 && !('nextCursor' in result && result.nextCursor);
    return <Chip key={value.id} variant="search" selected={chip === value.id} dim={off} disabled={off} retry={result?.status === 'error'}
      count={!off && result?.totalCountExact ? result.totalCount : undefined} onClick={() => { setChip(value.id); }}>{t(value.label)}</Chip>;
  });
  // SearchFrame owns the title (phone width, before typing), the field with Cancel, the scope chips, the late notice and the
  // no-match answer; the screen keeps its results under them.
  return <SearchTitleMenu.Provider value={titleMenu.open}><div className={styles.search} style={{'--search-card-scale': size, '--search-columns': Math.max(1, Math.round(7 / size))} as React.CSSProperties}>
    <SearchFrame title={compact && !searching ? t('web.search.title') : undefined}
      field={<form className={styles.field} role="search" onSubmit={event => { event.preventDefault(); submit(true); }}>
        <TextField ref={input} variant={compact ? 'search' : 'large-search'} type="search" autoComplete="off" spellCheck={false} value={text}
          aria-label={t('web.search.title')} placeholder={t('next.controls.searchLibraries')}
          onChange={event => { setText(event.currentTarget.value); setChip('all'); committed.current = ''; }}
          onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); results.current?.querySelector<HTMLElement>('button:not(:disabled),a[href]')?.focus(); } }}
          trailing={text ? <Button variant="icon" icon="i-x" iconOnly aria-label={t('web.search.clear')} onClick={() => { setText(''); setChip('all'); input.current?.focus(); }} />
            : <span className={styles.hint}><kbd>{t('next.controls.searchShortcut')}</kbd>{t('next.controls.searchFromAnywhere')}</span>} />
      </form>}
      cancel={compact && searching && context.effects.openHome && <Button variant="text" size="small"
        onClick={() => runScreenCommand(context, () => { context.effects.openHome?.(); })}>{t('action.cancel')}</Button>}
      scopes={!selecting && chips}
      notice={failed.length > 0 && <WaitingNotice icon="i-clock" action={{id: 'retry', label: t('next.states.tryAgain'), onAction: () => { void service.refresh(); }}}>
        {t('web.search.partial', {groups: new Intl.ListFormat(formatLocale, {style: 'long', type: 'conjunction'}).format(failed.map(value => t(searchGroupLabel(value.id))))})}</WaitingNotice>}
      none={empty ? {title: t(group ? 'web.search.nothingIn' : 'web.search.noMatches', group ? {group: t(searchGroupLabel(group))} : {query: text.trim()}), body: group ? undefined : t('web.search.noMatchesBody'),
        action: group ? <Button variant="primary" size="compact" onClick={() => setChip('all')}>{t('web.search.everything')}</Button> : undefined} : undefined}>
      <SearchResultStatus identity={`${snapshot.generation}:${text.trim()}:${group ?? ''}`} count={snapshot.phase === 'ready' && showing ? searchResultCount(groups) : undefined}/>
      {selecting && selection?.toolbar}
      <div ref={results} className={styles.results}>
        {!searching && beforeTyping}
        {clearFailed && <p role="alert">{t('web.search.clearFailed')}</p>}
        {problem && <p role="status">{t(problem === 'short' ? 'web.search.tooShort' : problem === 'words' ? 'web.search.tooManyWords' : 'web.search.tooLong')}</p>}
        {snapshot.phase === 'loading' && !showing && <SearchLoading key={snapshot.generation} />}
        {(snapshot.phase === 'error' || snapshot.phase === 'refresh-required') && <ScreenProblem embedded context={context} error={snapshot.error} retry={() => { if (binding.results.getSnapshot() === snapshot) void binding.results.retry().catch(context.effects.reportError); }} />}
        {empty && !group && browseInstead}
        {top && <TopResult binding={binding} result={top} fallbackArtwork={topAlbumArt} compact={compact}
          onOpen={() => runScreenCommand(context, () => { if (!top) return; binding.open(top.entry); commit(); })} />}
        {group && !empty ? <SearchGroupWindow binding={binding} group={group} result={groups.find(value => value.id === group)} selection={selection} onCommit={commit} />
          : allRows.map((result, groupIndex, ordered) => {
            const offset = ordered.slice(0, groupIndex).reduce((sum, value) => sum + value.items.length, 0);
            return <AllResultsRow key={`${snapshot.generation}:${result.id}`} result={result} binding={binding} selection={selection} excluded={top?.entry} size={size} onSeeAll={() => setChip(result.id)}
              renderEntry={(entry, position, selectionVisible, row) => <SearchResult key={keyOf(entry)} entry={entry} binding={binding} selection={selection} selectionVisible={selectionVisible} position={offset + position} onCommit={commit} row={row}
                albumArt={entry.kind === 'artist' ? artistAlbumArt(entry, groups) : undefined} />} />;
          })}
      </div>
    </SearchFrame>
  </div>{titleMenu.menu}</SearchTitleMenu.Provider>;
}

function SearchLoading() {
  const {t} = useSearchI18n();
  const elapsed = useLoadingClock();
  return <div className={styles.skeleton} role="status" aria-label={t('next.states.loading')}>{elapsed >= 300 && Array.from({length: 7}, (_, index) => <Skeleton className={styles.skeletonBlock} sheen={index === 2} key={index} />)}{elapsed >= 8000 && <Banner variant="quiet">{t('next.states.stillLoading')}</Banner>}</div>;
}

/** The one title menu this Search screen hosts; each result card opens it at its own ⋯. */
export const SearchTitleMenu = createContext<((anchor: HTMLElement, subject: TitleMenuSubject) => void) | undefined>(undefined);
const noSelectionSubscription = () => () => {};
const noSelectionSnapshot = () => 0;
const emptyLiveCards = new Map<string, never>();
const noLiveSnapshot = () => emptyLiveCards;
export function SearchResult({entry, binding, selection, selectionVisible = true, position = 0, onCommit, albumArt, row = false}: {entry: SearchEntry; binding: SearchBindings; selection?: SearchSelection; selectionVisible?: boolean; position?: number; onCommit: () => void; albumArt?: string;
  /** A phone's All view lists a group's first results as rows (final3-mobileweb-02). */
  row?: boolean}) {
  const {t, locale: formatLocale} = useSearchI18n();
  useSyncExternalStore(selection?.subscribe ?? noSelectionSubscription, selection?.getSnapshot ?? noSelectionSnapshot, selection?.getSnapshot ?? noSelectionSnapshot);
  const epoch = selection?.epoch();
  useLayoutEffect(() => {if (selection && selectionVisible && 'libraryId' in entry) return selection.register(entry, position);}, [selection, entry, position, epoch, selectionVisible]);
  const interactionRoot = useRef<HTMLDivElement>(null);
  const picked = useCardInteractionAdmission(selectionVisible && 'libraryId' in entry ? selection?.card(entry) : undefined, interactionRoot, !selectionVisible);
  const range = useSelectionRangePreview(picked);
  const {context} = binding, open = () => runScreenCommand(context, () => { binding.open(entry); onCommit(); });
  const channel = entry.kind === 'channel';
  const liveCards = useSyncExternalStore(channel ? binding.live.subscribe : noSelectionSubscription, channel ? binding.live.getSnapshot : noLiveSnapshot, channel ? binding.live.getSnapshot : noLiveSnapshot);
  const openMenu = useContext(SearchTitleMenu), more = useResultMore(binding, entry, picked, openMenu, onCommit);
  const art = context.artwork.foreground(entry.posterUrl, 380, 2 / 3);
  if (entry.kind === 'channel') {
    const live = liveCards.get(entry.id);
    if (live) return <LiveCard className={styles.liveCard} context="search" channel={live.channel}
      programme={live.programme} tint={live.tint} results onNavigate={open} logo={live.channel.logoUrl ? context.artwork.foreground(live.channel.logoUrl, 68, 1) : undefined} />;
    return <button className={styles.channel} type="button" onClick={open}><Icon name="i-tv" size={24} /><b>{entry.title}</b>{entry.subtitle && <small>{entry.subtitle}</small>}</button>;
  }
  if (!('libraryId' in entry)) return <CircleCard context="search" model={{title: entry.title, caption: entry.subtitle ? [{id: 'caption', text: entry.subtitle, role: 'context'}] : []}} covers={art ? [art] : []}
    initials={nameInitials(entry.title)} onNavigate={open} />;
  const model = entryCard(entry, {t, locale: formatLocale}, 'search'), playable = entryPlayable(entry);
  const props = {model, selection: picked, context: 'search' as const, watched: entry.watched, isNew: entry.new, onNavigate: open, onMore: more,
    onPlay: playable ? () => { void binding.play(entry).then(onCommit).catch(context.effects.reportError); } : undefined};
  if (row && entry.kind !== 'song' && entry.kind !== 'artist') {
    const shape = entry.kind === 'episode' ? 'wide' as const : ['album', 'book', 'audiobook_file'].includes(entry.kind) ? 'square' as const
      : (entry.kind === 'ebook' || entry.kind === 'comic') && (entry.publicationType === 'magazine' || entry.publicationType === 'newspaper') ? 'portrait' as const : 'poster' as const;
    const source = entry.kind === 'episode' ? context.artwork.foreground(entry.stillUrl ?? entry.backdropUrl, 224, 16 / 9) : context.artwork.foreground(entry.posterUrl, 112, shape === 'square' ? 1 : shape === 'portrait' ? 3 / 4 : 2 / 3);
    const title = entry.displayTitle ?? entry.title;
    return <ResultRow rootRef={interactionRoot} rootProps={range} art={<Artwork source={source} alt="" />} shape={shape} title={title}
      facts={model.caption.length ? model.caption.map(part => <span key={part.id}>{part.text}</span>) : undefined} selected={picked?.checked} preview={picked?.preview}
      lead={picked && <SelectionCircle variant="row" selected={picked.checked} selecting={picked.active} accessibilityLabel={t('next.selection.select')} onClick={event => {event.preventDefault(); picked.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'});}}/>}
      onPress={() => {if (picked?.active) picked.onToggle({range: false, source: 'pointer'}); else open();}}
      more={more && <Button variant="icon" size="small" icon="i-more" iconOnly aria-haspopup="menu" aria-label={t('next.browse.moreFor', {title})} onClick={event => more(event.currentTarget)} />} />;
  }
  if (entry.kind === 'song') return <div ref={interactionRoot} className={styles.songSelection} data-selected={picked?.checked || undefined} data-preview={picked?.preview || undefined} {...range}>{picked && <SelectionCircle variant="row" selected={picked.checked} selecting={picked.active} accessibilityLabel={t('next.selection.select')} onClick={event => {event.preventDefault(); picked.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'});}}/>}<button className={styles.song} type="button" onClick={event => {if (picked?.active) picked.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'}); else if (playable) void binding.play(entry).then(onCommit).catch(context.effects.reportError); else open();}}><Artwork source={context.artwork.foreground(entry.posterUrl, 88, 1)} alt="" /><span><b>{entry.displayTitle ?? entry.title}</b><small>{entry.artist?.name}{entry.album?.name && <span>{entry.album.name}</span>}</small></span><span>{clockText(entry.duration)}</span></button>{more && <Button className={styles.songMore} variant="icon" size="small" icon="i-more" iconOnly aria-haspopup="menu" aria-label={t('next.browse.moreFor', {title: entry.displayTitle ?? entry.title})} onClick={event => more(event.currentTarget)} />}</div>;
  if (entry.kind === 'episode') return <EpisodeTile {...props} length={durationText(entry.duration, t)} artwork={context.artwork.foreground(entry.stillUrl ?? entry.backdropUrl, 632, 16 / 9)} artworkKind={entry.stillUrl ? 'still' : 'backdrop'} description={entry.overview} />;
  if (entry.kind === 'artist') {
    const cover = entry.posterUrl ? art : albumArt ? context.artwork.foreground(albumArt, 380, 1) : undefined;
    return <CircleCard {...props} covers={cover ? [cover] : []} variant="artist" />;
  }
  if (entry.kind === 'ebook' || entry.kind === 'comic') {
    const kind = entry.publicationType === 'magazine' || entry.publicationType === 'newspaper' ? entry.publicationType : entry.kind === 'comic' ? 'comic' : 'book';
    const caption: readonly FactPart[] = entry.author ? [{id: 'author', text: entry.author, role: 'context'}] : [];
    return <CoverCard {...props} model={{...model, caption}} kind={kind} artwork={context.artwork.foreground(entry.posterUrl, 300, kind === 'magazine' || kind === 'newspaper' ? 3 / 4 : 2 / 3)}
      generated={entry.posterUrl ? undefined : {title: entry.title, author: entry.author, glyph: Array.from(entry.title)[0] ?? '', tint: generatedCoverTint(entry.title)}} />;
  }
  if (['album', 'book', 'audiobook_file'].includes(entry.kind)) return <SquareCard {...props} artwork={context.artwork.foreground(entry.posterUrl, 300, 1)} />;
  return <PosterCard {...props} artwork={art} progressPlacement="inset" />;
}

/** A result card's ⋯ (FX-S4): the one title menu, opened for this exact result of the answer on screen. Play is the
 * result's own fenced play and Select its own card selection; a person or channel has neither a title nor a menu. */
function useResultMore(binding: SearchBindings, entry: SearchEntry, picked: CardSelection | undefined,
  openMenu: ((anchor: HTMLElement, subject: TitleMenuSubject) => void) | undefined, onCommit: () => void) {
  const {context} = binding;
  const more = useCallback((anchor: HTMLElement) => {
    if (!openMenu || !('libraryId' in entry)) return;
    const playable = entryPlayable(entry);
    openMenu(anchor, {entry, title: entry.displayTitle ?? entry.title, current: () => binding.showing(entry),
      ...(playable ? {onPlay: () => { void binding.play(entry).then(onCommit).catch(context.effects.reportError); }} : {}),
      ...(picked ? {select: () => picked.onToggle({range: false, source: 'pointer'})} : {})});
  }, [binding, context, entry, picked, openMenu, onCommit]);
  return openMenu && 'libraryId' in entry ? more : undefined;
}

/** Desktop-search frame 3: a full-width Songs answer is the Music library's list, with
 * the entry's own artist, album, plays and length. Selection keeps the same row model. */
export function SongTableRow({entry, binding, selection, position = 0, onCommit}: {entry: SearchEntry; binding: SearchBindings; selection?: SearchSelection; position?: number; onCommit: () => void}) {
  const {t, number} = useSearchI18n();
  useSyncExternalStore(selection?.subscribe ?? noSelectionSubscription, selection?.getSnapshot ?? noSelectionSnapshot, selection?.getSnapshot ?? noSelectionSnapshot);
  const epoch = selection?.epoch();
  // A search answer can also carry a person or a channel, which have no library entry:
  // the row's selection and content helpers only ever receive a real song entry.
  const song = 'libraryId' in entry && entry.kind === 'song' ? entry : undefined;
  useEffect(() => {if (selection && song) return selection.register(song, position);}, [selection, song, position, epoch]);
  const interactionRoot = useRef<HTMLDivElement>(null);
  const picked = useCardInteractionAdmission(song ? selection?.card(song) : undefined, interactionRoot), range = useSelectionRangePreview(picked);
  const more = useResultMore(binding, entry, picked, useContext(SearchTitleMenu), onCommit);
  // select.html 16/17: on touch, press and hold opens the row's title menu, whose Select row starts selection.
  const holdSelection = useMemo(() => picked && more ? {...picked, onToggle: (intent: CardSelectionIntent) => {
    if (intent.source === 'long-press' && intent.anchor && !picked.active) {more(intent.anchor); return;}
    picked.onToggle(intent);
  }} : picked, [picked, more]);
  const hold = useCardHold({selection: holdSelection, row: song});
  if (!song) return null;
  const {context} = binding, open = () => runScreenCommand(context, () => { binding.open(song); onCommit(); });
  const playable = entryPlayable(song), title = song.displayTitle ?? song.title;
  const activate = (event: ReactMouseEvent) => {
    if (picked?.active) picked.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'});
    else if (playable) void binding.play(song).then(onCommit).catch(context.effects.reportError);
    else open();
  };
  return <div ref={interactionRoot} className={styles.songTableRow} data-selected={picked?.checked || undefined} data-preview={picked?.preview || undefined} {...range}>
    <span className={styles.songIndex}><button type="button" className={styles.songIndexPlay} onClick={activate} aria-label={t('next.browse.play', {title})}><span>{number(position + 1)}</span><Icon name="i-play" size={16}/></button></span>
    <span className={styles.songTitle}>{picked && <SelectionCircle variant="row" selected={picked.checked} selecting={picked.active} accessibilityLabel={t('next.selection.select')} onClick={event => {event.preventDefault(); picked.onToggle({range: event.shiftKey, source: event.detail === 0 ? 'keyboard' : 'pointer'});}}/>}
    <button type="button" className={styles.songTitleCell} {...hold.handlers} onBlur={() => hold.cancel()} onClick={event => {if (hold.consumeClick()) {event.preventDefault(); return;} activate(event);}} aria-label={title}><Artwork source={context.artwork.foreground(song.posterUrl, 88, 1)} alt="" />
      <span className={styles.songTitleText}><b>{title}</b>
        {/* music-plus f8: a list that mixes albums carries the song's own notable formats after
            its title, at most two; the title shortens first and a badge never does. */}
        {song.audioFacts && musicFormatBadges(song.audioFacts).map(badge => <span key={typeof badge === 'string' ? badge : formatSignalText(badge, t)} className={styles.songBadge}>{typeof badge === 'string' ? badge : formatSignalText(badge, t)}</span>)}
      </span></button></span>
    <span className={styles.songArtist}>{song.artist?.name}</span>
    <span className={styles.songAlbum}>{song.album?.name}</span>
    <span className={styles.songPlays}>{song.plays === undefined ? undefined : number(song.plays)}</span>
    <span className={styles.songLength}>{clockText(song.duration)}</span>
    {more && <Button className={styles.songMore} variant="icon" size="small" icon="i-more" iconOnly aria-haspopup="menu" aria-label={t('next.browse.moreFor', {title})} onClick={event => more(event.currentTarget)} />}
  </div>;
}

function SearchGroupWindow({binding, group, result, selection, onCommit}: {binding: SearchBindings; selection?: SearchSelection; group: SearchGroup; result?: SearchGroupResult; onCommit: () => void}) {
  const {t} = useSearchI18n();
  const shellWidth = useShellWidth(), compact = shellWidth < 600, tablet = shellWidth < 1024;
  const window = useMemo(() => appendedWindow<SearchEntry>(keyOf), []);
  const entries = useRef<readonly SearchEntry[]>([]), key = useRef(''), [, redraw] = useState(0);
  const snapshot = binding.service.getSnapshot(), queryKey = JSON.stringify([snapshot.query?.q, group, snapshot.data?.scope.viewerFence, snapshot.data?.revision]);
  useEffect(() => {
    if (!result || snapshot.phase !== 'ready') return;
    if (key.current !== queryKey || !snapshot.pagination.cursor) entries.current = [];
    key.current = queryKey;
    const seen = new Set(entries.current.map(keyOf));
    entries.current = [...entries.current, ...result.items.filter(value => !seen.has(keyOf(value)))];
    window.set(entries.current); redraw(value => value + 1);
  }, [window, result, queryKey, snapshot.phase, snapshot.pagination.cursor]);
  useEffect(() => () => window.dispose(), [window]);
  const songs = group === 'songs', live = group === 'live-tv', episodes = group === 'episodes';
  const square = group === 'albums' || group === 'artists' || group === 'people';
  const gap = compact ? 12 : 16;
  const cardWidth = episodes ? (compact ? Math.max(240, shellWidth - 40) : tablet ? 262 : 316) : live ? (compact ? Math.max(240, shellWidth - 40) : 300) : compact ? (square ? 112 : 100) : 174;
  const rowHeight = songs ? 58 : live ? 128 : episodes ? Math.round(cardWidth * 9 / 16) + 108 : square ? Math.round(cardWidth) + 56 : Math.round(cardWidth * 1.5) + 58;
  return <section className={styles.single}><h2>{t(searchGroupLabel(group))}{songs && result?.totalCountExact && <span className={styles.resultTotal}>{t('web.search.results', {count: result.totalCount})}</span>}</h2>
    {songs && <div className={styles.songColumns} aria-hidden="true"><span>{t('next.browse.number')}</span><span>{t('next.browse.title')}</span><span>{t('next.browse.artist')}</span><span>{t('next.browse.album')}</span><span>{t('next.browse.plays')}</span><span>{t('next.browse.duration')}</span></div>}
    <WindowedGrid collection={window.collection} label={t(searchGroupLabel(group))}
    cardWidth={cardWidth} fullWidth={songs || (compact && (episodes || live))} rowHeight={rowHeight} height="calc(100vh - 270px)" gap={gap}
    // Desktop-search frame 3 draws the Songs table as contiguous rows, like the Music library's.
    {...(songs ? {rowGap: 0} : {})}
    renderItem={(entry, item) => songs ? <SongTableRow entry={entry} binding={binding} selection={selection} position={item.index} onCommit={onCommit} /> : <SearchResult entry={entry} binding={binding} selection={selection} position={item.index} onCommit={onCommit} />} renderPlaceholder={index => <span className={styles.placeholder} key={index} />}
    onVisibleRange={(_, last) => { if (last >= entries.current.length - 20 && result?.nextCursor && binding.service.getSnapshot().phase === 'ready') void binding.service.next(group); }} /></section>;
}
