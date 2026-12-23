import {enterRecordingsPage, leaveRecordingsPage, type RecordingsNavigation, type RecordingsView} from './recordings-history';
import {serverNow} from '@core/server-clock.ts';
import {liveGuideStale, liveServerWideNotice} from '@core/presentation/live-availability.ts';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {useLocation, useSearch} from '@tanstack/react-router';
import {defaultI18n} from '@i18n';
import {clampGuideStart, guideDayMenu, guideNowStart, guideRange, localDayStart, legacyChannel, pxPerMsFor, type GuideChannelRow, type GuideProgram} from '@core/guide/index.ts';
import {dayPrimeTime} from '@core/channel-guide.ts';
import {liveChannel, liveGuideChannel} from '@core/guide/next-source.ts';
import type {GuideSourceSummaries, GuideSourceSummary} from '@core/guide/directory.ts';
import type {LegacyGuideOptions} from '@core/guide/legacy-source.ts';
import {dependsOn} from '@core/freshness-hub.ts';
import {useQuietRefresh} from '../../platform/freshness';
import {defineWebScreen} from '../../route-registry';
import {useProtectedWebScreenContext} from '../../route-registry-view';
import {router} from '../../router';
import {Banner, ToastHost, type ToastData} from '../../kit/overlays';
import {StateView} from '../../kit/states';
import {useWindowHeight} from '../../kit/theme';
import {useShellWidth} from '../../shell/viewport';
import {useCommittedLibraryScreenContext, type ProtectedLibraryScreen} from '../browse/screen-context';
import {useScreenAppearance} from '../browse/screen-preferences';
import type {ScreenContext} from '../detail/context';
import {SeriesRulesEntry} from './SeriesRulesEntry';
import {ScreenProblem} from '../detail/ScreenProblem';
import {ProgrammePanel} from './ProgrammePanel';
import {RecordingsScreen} from './RecordingsScreen';
import {parseLiveScreenSearch, type LiveScreenSearch} from './route-search';
import {liveProgramWindow} from './program-window';
import {useGuideViewPreference} from './guide-view-preference';
import {LiveOnNow} from './OnNow';
import {GuideScreen, channelKey} from './GuideScreen';
import {createGuideRows} from './guide-rows';
import {startReminderScheduler} from './reminders';
import {guideChannelEditorDestination, guideChannelMenuEntries} from './channel-menu';
import {useLiveLease, type LiveLease} from './useLiveLease';
import type {RowWitness, SelectionAdmission} from './row-witness';
import styles from './live.module.css';

const t = defaultI18n.t;
const liveDependencies = [dependsOn.list('guide'), dependsOn.list('liveSources'), dependsOn.list('libraryChannels'), dependsOn.list('myRecordings'), dependsOn.personal(), dependsOn.event('stream.resync')];
type Selected = Readonly<{lease: LiveLease; channel: GuideChannelRow; programme?: GuideProgram; admission: SelectionAdmission; openSeries?: boolean}>;
type ReadAttempt = Readonly<{current: () => boolean; retire: () => void}>;
/** `renewed`: the guide was read again while this panel was open and its channel is still there. The row object it was opened
 * from is gone, so the opening itself, not that row, admits its commands from then on. */
type CommittedSelection = {selection: Selected; live: boolean; renewed?: boolean; admission: SelectionAdmission};
type GuideCommands = Readonly<{
  select: (channel: GuideChannelRow, programme?: GuideProgram, witness?: RowWitness) => void; play: (channel: GuideChannelRow, admission?: SelectionAdmission) => void;
  favorite: (channel: GuideChannelRow, witness?: RowWitness) => void; hidden: (channel: GuideChannelRow, hidden: boolean, witness?: RowWitness) => void;
  edit: (channel: GuideChannelRow) => void; retry: () => void}>;
const noSubscribe = () => () => {};
const emptySnapshot = Object.freeze({version: 0, channelsError: false});
const noSnapshot = () => emptySnapshot;
const noFailure = () => undefined;

/** The guide page a row was admitted through: its own source and provenance,
 * never a newer row with the same id. */
/** The sources the guide shows: the switcher's one source, or every source of the chosen kind. */
function selectGuideSources(sources: readonly GuideSourceSummary[] | undefined, search: LiveScreenSearch): readonly GuideSourceSummary[] {
  return sources?.filter(source => (!search.sourceId || source.id === search.sourceId) && (!search.kind || search.kind === 'all' || source.provenance === search.kind)) ?? [];
}
/** The channel the player starts: a new-server row as its guide channel, an old-guide row as it was read. */
function playableChannel(options: LegacyGuideOptions, row: GuideChannelRow) {
  const channel = admittedChannel(options, row) ? liveGuideChannel(row) ?? legacyChannel(row) : undefined;
  return channel && channel.tuneAvailable && !channel.tuneUnavailableReason ? channel : undefined;
}
function admittedChannel(options: LegacyGuideOptions, row: GuideChannelRow) {
  // A new-server row is one it answered for the channels asked for: its source and group are the server's own filters.
  if (liveChannel(row)) return options.kind === 'library-channel' && row.kind !== 'library' || options.kind === 'live-source' && row.kind === 'library' ? undefined : row;
  const channel = legacyChannel(row);
  if (!channel) return undefined;
  if (options.kind !== 'all' && channel.provenance !== options.kind) return undefined;
  if (options.sourceId && channel.sourceId !== options.sourceId) return undefined;
  return channel;
}
/** This guide page's own membership witness: the same row object at the same
 * row index, in the store that drew it. A replacement page has other objects. */
function guideWitness(lease: LiveLease, index: number, channel: GuideChannelRow): RowWitness {
  return {row: channel, current: () => lease.live && lease.life.current() && lease.routeCurrent() && lease.bindings.store.channelAt(index) === channel};
}
/** The exact source/channel/kind a deep link asked to read. */
const linkKey = (sourceId?: string, channelId?: string, kind?: string) => JSON.stringify([sourceId ?? '', channelId ?? '', kind ?? '']);
function currentLink() {
  const value = router.state.location.search as unknown as Record<string, unknown>;
  return linkKey(typeof value.sourceId === 'string' ? value.sourceId : undefined,
    typeof value.channelId === 'string' ? value.channelId : undefined, typeof value.kind === 'string' ? value.kind : undefined);
}

function BoundLive({captured}: {captured: ProtectedLibraryScreen}) {
  const search = parseLiveScreenSearch(useSearch({from: '/live'}));
  const pathname = useLocation({select: location => location.pathname});
  const context = useCommittedLibraryScreenContext(captured, pathname, () => router.state.location.pathname === pathname);
  return context ? <LiveArea captured={captured} context={context} search={search} pathname={pathname}/> : null;
}

function LiveArea({captured, context, search, pathname}: {captured: ProtectedLibraryScreen; context: ScreenContext; search: LiveScreenSearch; pathname: string}) {
  const width = useShellWidth(), height = useWindowHeight();
  const appearance = useScreenAppearance(captured.context)!;
  const timezone = defaultI18n.region.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const owner = context.identity?.viewer.role === 'owner';
  const key = JSON.stringify({kind: search.kind ?? 'all', sourceId: search.sourceId ?? '', timezone, group: search.group, favorites: search.favorites,
    search: search.q, sort: search.sort === 'name' ? 'name' : 'number', ...(owner && search.hidden ? {includeServerHidden: true} : {})} satisfies LegacyGuideOptions);
  const runtime = captured.binding.playback?.runtime, routeCurrent = () => router.state.location.pathname === pathname;
  const [reopen, setReopen] = useState(0);
  const lease = useLiveLease(context, key, pathname, routeCurrent, runtime, reopen);
  const store = lease?.bindings.store;
  const snapshot = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? noSnapshot, store?.getSnapshot ?? noSnapshot);
  const failure = lease?.bindings.failure;
  const authorityFailure = useSyncExternalStore(failure?.subscribe ?? noSubscribe, failure?.getSnapshot ?? noFailure, failure?.getSnapshot ?? noFailure);
  const [summary, setSummary] = useState<{lease: LiveLease; value: GuideSourceSummaries}>();
  const [failed, setFailed] = useState<LiveLease>(), [attempt, setAttempt] = useState(0);
  const [groupChipLimit, setGroupChipLimit] = useState(24);
  useEffect(() => {
    if (!lease) return;
    let current = true;
    void lease.bindings.sources().then(value => {if (current && lease.life.current()) {setSummary({lease, value});setFailed(undefined);}})
      .catch(() => {if (current && lease.life.current()) {setSummary(undefined);setFailed(lease);}});
    return () => {current = false;};
  }, [lease, attempt]);
  const searchKey = JSON.stringify(search);
  const navigate = useCallback((change: Partial<LiveScreenSearch>) => {
    const filtersChanged = ['sourceId', 'kind', 'group', 'favorites', 'q', 'hidden'].some(key => Object.hasOwn(change, key));
    if (context.isCurrent()) void router.navigate({to: '/live', search: {...JSON.parse(searchKey), ...(filtersChanged ? {channelId: undefined} : {}), ...change}, replace: true, resetScroll: false}).catch(context.effects.reportError);
  }, [context, searchKey]);
  // The viewer's own position in time; until they move, the guide opens with now at 25%.
  const [anchor, setStart] = useState<number>(), [now, setNow] = useState(serverNow), [selected, setSelected] = useState<Selected>();
  const [committedSelection, setCommittedSelection] = useState<CommittedSelection>();
  const committedSelectionRef = useRef<CommittedSelection | undefined>(undefined);
  const reads = useRef<ReadAttempt | undefined>(undefined);
  // A link whose panel was closed is used up: it must not open the panel again while the address still names it.
  const closedLink = useRef<string>(undefined);
  const selectRow = useCallback((selection: Selected) => {
    // A row choice replaces any deep-link read still in flight.
    reads.current?.retire();reads.current = undefined;setSelected(selection);
  }, []);
  // Publish the exact committed selection. Its cleanup retires only the
  // admission of the selection it published; a successor owns its own.
  useLayoutEffect(() => {
    if (!selected || !lease || selected.lease !== lease) return;
    // A stable admission for every retained panel command: the original row
    // admission plus this exact committed selection's own live flag.
    const committed: CommittedSelection = {selection: selected, live: true,
      admission: {row: selected.channel, current: () => committed.live && (selected.admission.current() || committed.renewed === true && lease.live && lease.life.current() && lease.routeCurrent())}};
    committedSelectionRef.current = committed;
    setCommittedSelection(committed);
    return () => {
      committed.live = false;
      if (committedSelectionRef.current === committed) committedSelectionRef.current = undefined;
      selected.admission.retire?.();
    };
  }, [selected, lease]);
  const closeSelection = (target: Selected) => {
    const committed = committedSelectionRef.current;
    if (!committed?.live || committed.selection !== target) return;
    // Consume before dispatch so a retained same-tick callback refuses.
    committedSelectionRef.current = undefined;committed.live = false;
    if (search.channelId) {closedLink.current = linkKey(search.sourceId, search.channelId, search.kind);navigate({channelId: undefined});}
    setSelected(current => current === target ? undefined : current);
  };
  const setupPorts = useRef({closeSelection});
  useLayoutEffect(() => {setupPorts.current = {closeSelection};});
  useEffect(() => {const timer = setInterval(() => setNow(serverNow()), 30_000);return () => clearInterval(timer);}, []);
  useLayoutEffect(() => {
    // A link names the channel by its id (Search, a notice); the guide answers it whatever source it is on.
    if (!lease || !search.channelId) return;
    const request = new AbortController(), link = linkKey(search.sourceId, search.channelId, search.kind);
    // The deep-link read owns a local admission for this exact link. Layout
    // retirement, a newer read, a row choice, or a cleared selection retires
    // it; the admission also checks the current route search, so a same-path
    // replacement never keeps the old panel's commands alive until passive
    // cleanup. Its result can never replace a successor.
    let attemptLive = true;
    const attempt: ReadAttempt = {current: () => attemptLive && link === currentLink() && lease.live && lease.life.current() && lease.routeCurrent(),
      retire: () => {attemptLive = false;}};
    reads.current?.retire();reads.current = attempt;
    void lease.bindings.selectedChannel({channelId: search.channelId}, request.signal).then(found => {
      if (!found || request.signal.aborted || !attempt.current()) return;
      const row = found.row;
      setSelected({lease, channel: row, ...(found.now ? {programme: found.now} : {}), admission: {row, current: attempt.current, retire: attempt.retire}});
    }).catch(error => {if (!request.signal.aborted && attempt.current()) lease.screen.effects.reportError(error);});
    return () => {attempt.retire();request.abort();if (reads.current === attempt) reads.current = undefined;};
  }, [lease, search.sourceId, search.channelId, search.kind]);
  const phone = width < 600, landscape = width >= 600 && height < 600 && width > height, column = phone ? 60 : width < 1024 || landscape ? 180 : 284, rowHeight = phone ? 72 : width < 1024 || landscape ? 62 : 76;
  const scale = pxPerMsFor(width < 1024 || landscape ? 90 : 240), spanMs = Math.max(1, width - column) / scale;
  // Now puts now at 25% of the span, and every move stays inside the published range.
  const range = guideRange(selectGuideSources(summary && summary.lease === lease ? summary.value.sources : undefined, search));
  const start = anchor ?? guideNowStart(now, spanMs, range), end = start + spanMs;
  const moveTo = (next: number) => setStart(clampGuideStart(next, spanMs, serverNow(), range));
  // The opening position is fixed once the guide has a width, so the view never creeps with the clock.
  const opening = width > column ? start : undefined;
  useEffect(() => {if (opening !== undefined) setStart(value => value ?? opening);}, [opening]);
  const {view, remember} = useGuideViewPreference({...context.scope, kind: search.kind ?? 'all', sourceId: search.sourceId ?? ''}, search.view, context.isCurrent);
  const {start: readStart, end: readEnd} = liveProgramWindow(view, start, end, now);
  // The guide body scrolls with the page; the loaded window is the visible rows.
  const [visible, setVisible] = useState({first: 0, last: Math.max(0, Math.ceil(640 / rowHeight))});
  const onVisibleWindow = useCallback((first: number, last: number) => setVisible(old => old.first === first && old.last === last ? old : {first, last}), []);
  const first = visible.first, last = visible.last;
  useEffect(() => {if (lease) lease.bindings.store.setViewport({firstRow: first, lastRow: last, start: readStart, end: readEnd});}, [lease, first, last, readStart, readEnd]);
  useEffect(() => {
    if (!search.channelId) closedLink.current = undefined;
    if (!lease || !search.channelId || selected?.lease === lease || closedLink.current === linkKey(search.sourceId, search.channelId, search.kind)) return;
    for (let index = first; index <= last; index++) {
      const channel = lease.bindings.store.channelAt(index);
      if (channel?.id !== search.channelId || !admittedChannel(lease.options, channel)) continue;
      const programme = lease.bindings.store.programsFor(index, readStart, readEnd).programs.find(programme => programme.start <= now && now < programme.end);
      if (programme) selectRow({lease, channel, programme, admission: guideWitness(lease, index, channel)});
      return;
    }
  }, [lease, snapshot.version, search.channelId, search.sourceId, search.kind, selected, first, last, readStart, readEnd, now, selectRow]);
  // Drawn for the committed page even when a row witness has since retired;
  // every retained action checks that exact admission again.
  const currentSelection = committedSelection?.live && committedSelection.selection === selected && lease && committedSelection.selection.lease === lease
    && lease.live && lease.routeCurrent() && committedSelection.admission.row === committedSelection.selection.channel ? committedSelection : undefined;
  useQuietRefresh('live-guide', async refresh => {
    if (!lease) return;
    // The panel open when this refresh began stays open while its channel and programme still exist: what someone is part way
    // through filling in is not lost to unrelated changes. A row or deep link opened while it awaited is not touched.
    const originalCommitted = committedSelectionRef.current, originalRead = reads.current;
    await refresh.settle();
    if (refresh.signal.aborted || !lease.life.current()) return;
    const value = await lease.bindings.refresh(refresh.signal);
    if (!refresh.signal.aborted && lease.life.current()) {
      // A deep link that was already pending when this refresh began cannot
      // publish after it. A read opened while we awaited is not touched.
      const opened = originalCommitted?.selection.admission;
      if (originalRead && reads.current === originalRead && opened?.current !== originalRead.current) {originalRead.retire();reads.current = undefined;}
      const held = () => !!originalCommitted?.live && committedSelectionRef.current === originalCommitted;
      if (originalCommitted && held() && !opened?.retire) originalCommitted.renewed = true;
      setSummary({lease, value});setFailed(undefined);
      if (!originalCommitted || !held()) return;
      const found = await lease.bindings.selectedChannel({channelId: originalCommitted.selection.channel.id}, refresh.signal).catch(() => true);
      if (!found && held()) closeSelection(originalCommitted.selection);
    }
  }, () => !!lease && summary?.lease === lease, {dependencies: liveDependencies, everyMs: 0});
  // The same for its programme, once the guide has read that stretch of the channel again.
  useEffect(() => {
    const committed = committedSelectionRef.current, programme = committed?.selection.programme;
    if (!lease || !committed?.renewed || !programme || committed.selection.lease !== lease) return;
    for (let index = first; index <= last; index++) {
      if (lease.bindings.store.channelAt(index)?.id !== committed.selection.channel.id) continue;
      const row = lease.bindings.store.programsFor(index, programme.start, programme.end);
      if (row.complete && !row.programs.some(value => value.id === programme.id)) setupPorts.current.closeSelection(committed.selection);
      return;
    }
  }, [lease, snapshot.version, first, last]);
  const onChanged = useCallback(() => {
    if (!lease || !lease.life.current() || !lease.routeCurrent()) return;
    lease.bindings.store.invalidate();
    setAttempt(value => value + 1);
  }, [lease]);
  // One channel preference at a time: the next one is made against the re-read row's revision.
  const [preferenceBusy, setPreferenceBusy] = useState<LiveLease>();
  const channelPreference = (channel: GuideChannelRow, witness: RowWitness | undefined, values: Readonly<{favorite: boolean; hidden: boolean}>) => {
    if (!lease || preferenceBusy === lease || !witness || witness.row !== channel || !witness.current() || !admittedChannel(lease.options, channel)) return;
    setPreferenceBusy(lease);
    void lease.bindings.channelPreference(channel, values).then(onChanged, lease.screen.effects.reportError)
      .finally(() => {if (lease.life.current()) setPreferenceBusy(current => current === lease ? undefined : current);});
  };
  const [visibilityToast, setVisibilityToast] = useState<{lease: LiveLease; toast: ToastData}>();
  const visibilityBusy = useRef(false);
  useEffect(() => {
    if (!lease) return;
    return startReminderScheduler(context.scope, reminder => {
      if (!lease.live || !lease.life.current() || !lease.routeCurrent()) return;
      const message = t('guide.reminder', {title: reminder.title, channel: reminder.channelName});
      if (context.effects.notify) {
        context.effects.notify(message);
      } else {
        setVisibilityToast({lease, toast: {id: crypto.randomUUID(), message}});
      }
    });
  }, [lease, context]);
  const channelHidden = (channel: GuideChannelRow, hidden: boolean, witness?: RowWitness, expected?: Readonly<{revision: number; hidden: boolean}>) => {
    if (!lease || !owner || visibilityBusy.current || !lease.life.current() || !lease.routeCurrent() || (!expected && (!witness || witness.row !== channel || !witness.current()))) return;
    visibilityBusy.current = true;setPreferenceBusy(lease);
    void lease.bindings.channelHidden(channel, hidden, expected).then(receipt => {
      if (!lease.life.current() || !lease.routeCurrent()) return;
      onChanged();
      setVisibilityToast({lease, toast: {id: crypto.randomUUID(), message: t(hidden ? 'channels.hiddenNotice' : 'channels.shownNotice'),
        action: {label: t('action.undo'), onAction: () => channelHidden(channel, receipt.previousHidden, undefined, receipt)}}});
    }, lease.screen.effects.reportError).finally(() => {visibilityBusy.current = false;if (lease.life.current()) setPreferenceBusy(current => current === lease ? undefined : current);});
  };
  const editChannel = (channel: GuideChannelRow) => {
    if (context.isCurrent()) void router.navigate(guideChannelEditorDestination(channel.id)).catch(context.effects.reportError);
  };
  const openRecordings = useCallback((target: Selected) => {
    // An old panel's callback cannot retire or navigate away from a successor.
    const committed = committedSelectionRef.current;
    if (!committed?.live || committed.selection !== target) return;
    if (!target.lease.live || !target.lease.life.current() || !target.lease.routeCurrent()
      || target.admission.row !== target.channel || !target.admission.current()) return;
    // Consume before dispatch so a retained same-tick callback refuses.
    committedSelectionRef.current = undefined;committed.live = false;
    closedLink.current = currentLink();
    setSelected(current => current === target ? undefined : current);
    if (context.isCurrent()) void enterRecordings(JSON.parse(searchKey), 'upcoming').catch(context.effects.reportError);
  }, [context, searchKey]);
  const rowsOf = useMemo(() => lease && createGuideRows((index, start, end) => ({channel: lease.bindings.store.channelAt(index), ...lease.bindings.store.programsFor(index, start, end)}),
    (index, channel) => guideWitness(lease, index, channel)), [lease]);
  // What a guide row is given stays the same function between renders and acts on the page as it is when it is called.
  const commands = useRef<GuideCommands>(undefined);
  const selectCell = useCallback<GuideCommands['select']>((channel, programme, witness) => commands.current?.select(channel, programme, witness), []);
  const playRow = useCallback<GuideCommands['play']>((channel, admission) => commands.current?.play(channel, admission), []);
  const retryRows = useCallback(() => commands.current?.retry(), []);
  const channelLogo = useCallback((url: string | undefined) => context.artwork.foreground(url, 92, 1), [context.artwork]);
  const menuBusy = !!lease && preferenceBusy === lease;
  const channelMenu = useCallback((channel: GuideChannelRow, witness?: RowWitness) => guideChannelMenuEntries(channel, {owner, busy: menuBusy,
    onFavorite: row => commands.current?.favorite(row, witness), onHidden: (row, hidden) => commands.current?.hidden(row, hidden, witness), onEdit: row => commands.current?.edit(row)}), [owner, menuBusy]);
  if (!lease || !rowsOf) return null;
  if (authorityFailure) return <ScreenProblem context={lease.screen} error={authorityFailure} retry={() => {if (context.isCurrent()) setReopen(value => value + 1);}}/>;
  if (!lease.live || !lease.life.current() || !lease.routeCurrent()) return null;
  // Watching a channel is the ordinary player: a new-server row is started by its id, an old-guide row as before.
  const play = (channel: GuideChannelRow, admission?: SelectionAdmission) => {
    const actual = playableChannel(lease.options, channel), playback = lease.playbackOwner;
    if (!actual || !playback || !admission || admission.row !== channel) return;
    const current = () => lease.live && lease.life.current() && lease.routeCurrent() && admission.row === channel
      && admission.current() && !!playableChannel(lease.options, channel);
    if (!current()) return;
    void playback.playFromGuide(actual, {signal: lease.life.signal(), isCurrent: current}).catch(lease.screen.effects.reportError);
  };
  const onPlay = lease.playbackOwner ? playRow : undefined;
  commands.current = {play,
    select: (channel, programme, witness) => {if (!witness || witness.row !== channel || !witness.current() || !admittedChannel(lease.options, channel)) return;selectRow({lease, channel, ...(programme ? {programme} : {}), admission: witness});},
    favorite: (row, witness) => channelPreference(row, witness, {favorite: !row.favorite, hidden: legacyChannel(row)?.hidden ?? liveChannel(row)?.hidden ?? false}),
    hidden: (row, hidden, witness) => channelHidden(row, hidden, witness), edit: editChannel,
    retry: () => {if (lease.life.current()) lease.bindings.store.retry();}};
  const sources = summary?.lease === lease ? summary.value.sources : undefined;
  const selectedSources = selectGuideSources(sources, search);
  const groupCounts = new Map<string, number>();
  // Source summaries partition channels. Their published counts are combined,
  // never calculated from the loaded guide page or a lineup scan.
  for (const source of selectedSources) for (const group of source.groupCounts) groupCounts.set(group.name, (groupCounts.get(group.name) ?? 0) + group.count);
  const groups = [...groupCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const visibleGroups = groups.slice(0, groupChipLimit);
  if (search.group && !visibleGroups.some(([name]) => name === search.group)) {
    const active = groups.find(([name]) => name === search.group);
    if (active) visibleGroups.push(active);
  }
  const hiddenGroupCount = Math.max(0, groups.length - visibleGroups.length);
  const through = range.end, days = guideDayMenu(now, start, timezone, range), today = localDayStart(now, timezone);
  const weekdayFormat = new Intl.DateTimeFormat(defaultI18n.region.formatLocale, {weekday: 'long', timeZone: timezone});
  const shortDayFormat = new Intl.DateTimeFormat(defaultI18n.region.formatLocale, {weekday: 'short', month: 'short', day: 'numeric', timeZone: timezone});
  const monthDayFormat = new Intl.DateTimeFormat(defaultI18n.region.formatLocale, {month: 'short', day: 'numeric', timeZone: timezone});
  const throughDay = through === undefined ? undefined : weekdayFormat.format(through - 1);
  // A server without the sources list (the server follow-up) still has channels: the page goes by the channels it reads,
  // offering All and Favorites, and says there are none only when there are none.
  const noChannels = !!sources && !sources.length && snapshot.total === 0;
  const hasSources = !!sources?.length || !!snapshot.total;
  // A stale guide and a server-wide reason are said once, from the server's own state.
  const serverWide = liveServerWideNotice(selectedSources, owner), stale = liveGuideStale(selectedSources);
  const openLiveSettings = () => {if (context.isCurrent()) void router.navigate({to: '/settings', search: {scope: 'server', section: 'live'}}).catch(context.effects.reportError);};
  const guideNotice = serverWide || stale ? <>
    {serverWide && <Banner icon="i-warn"><b>{t(serverWide.title)}</b> {t(serverWide.body)}</Banner>}
    {stale && <Banner icon="i-clock" {...(owner ? {action: {label: t('guide.openSource'), onAction: openLiveSettings}} : {})}>{t('guide.stale')}</Banner>}
  </> : undefined;
  const total = snapshot.total ?? Math.max(1, last + 1);
  const rows = rowsOf(first, last, readStart, readEnd);
  // The count of favourites is the server's, from its sources list; a server without that list gives none to show.
  const favoriteCount = selectedSources.reduce((sum, source) => sum + source.favoriteCount, 0);
  const chips = [
    {id: 'all', label: t('channels.filterAll'), count: snapshot.total, selected: !search.group && !search.favorites, onSelect: () => navigate({group: undefined, favorites: undefined})},
    {id: 'favorites', label: t('channels.favorites'), favorites: true, ...(selectedSources.length ? {count: favoriteCount} : {}), selected: search.favorites === true, onSelect: () => navigate({favorites: !search.favorites || undefined, group: undefined})},
    ...visibleGroups.map(([group, count]) => ({id: `group:${group}`, label: group, count, selected: search.group === group, onSelect: () => navigate({group, favorites: undefined})})),
    ...(hiddenGroupCount > 0 ? [{id: 'groups:more', label: t('action.showMore'), count: hiddenGroupCount, selected: false, onSelect: () => setGroupChipLimit(limit => limit + 24)}] : []),
    ...(owner ? [{id: 'hidden', label: t('channels.showHidden'), selected: search.hidden === true, onSelect: () => navigate({hidden: !search.hidden || undefined})}] : []),
  ];
  const sourceOptions = [{value: 'all', label: t('channels.all')},
    ...(sources ?? []).map(source => ({value: JSON.stringify(['source', source.provenance, source.id]), label: source.provenance === 'library-channel' ? t('channels.custom.name') : source.name}))];
  const switchSource = (value: string) => {
    const source = sources?.find(source => JSON.stringify(['source', source.provenance, source.id]) === value);
    if (source) navigate({sourceId: source.id, kind: source.provenance, channelId: undefined, group: undefined});
    else if (value === 'all') navigate({sourceId: undefined, kind: undefined, channelId: undefined, group: undefined});
  };
  const sourceName = search.sourceId ? selectedSources[0]?.provenance === 'library-channel' ? t('channels.custom.name') : selectedSources[0]?.name : t('channels.all');
  return <>
    {failed === lease ? <div className={styles.guideState}><StateView title={t('next.states.pageFailed')} body={t('next.states.pageFailedBody')} primary={{id: 'retry', label: t('next.states.tryAgain'), onPress: () => {if (lease.life.current() && lease.routeCurrent()) setAttempt(value => value + 1);}}}/></div>
      : noChannels && !owner ? <div className={styles.guideState}><StateView title={t('channels.noSourcesTitle')} body={t(context.identity?.viewer.role === 'owner' ? 'channels.noSourcesOwner' : 'channels.noSourcesMember')}/></div>
        : <GuideScreen title={t('next.home.shell.live')} channelLogo={channelLogo}
          switcher={hasSources ? {value: search.sourceId ? JSON.stringify(['source', selectedSources[0]?.provenance, search.sourceId]) : 'all', options: sourceOptions, onChange: switchSource} : undefined}
          summary={hasSources ? {name: sourceName ?? t('channels.all'), ...(snapshot.total !== undefined ? {channels: snapshot.total} : {}), ...(throughDay ? {through: t('next.live.guideThrough', {day: throughDay})} : {})} : undefined}
          onTabChange={() => {if (context.isCurrent()) void enterRecordings(JSON.parse(searchKey), 'upcoming').catch(context.effects.reportError);}}
          chips={chips}
          onPlay={onPlay}
          onRecord={(channel, programme, witness) => {if (!witness || witness.row !== channel || !witness.current() || !admittedChannel(lease.options, channel)) return;selectRow({lease, channel, ...(programme ? {programme} : {}), admission: witness, openSeries: true});}}
          onNow={width >= 1024 && hasSources ? <LiveOnNow owner={lease.bindings} now={now} timezone={timezone} artwork={context.artwork} reducedMotion={appearance.reducedMotion}
            onOpen={(channel, programme, witness) => {if (!witness || witness.row !== channel || !witness.current() || !admittedChannel(lease.options, channel)) return;selectRow({lease, channel, programme, admission: witness});}}
            onPlay={onPlay}/> : undefined}
          day={{label: t('guide.day'), value: String(localDayStart(start, timezone)),
            options: days.map((day, index) => ({value: String(day), label: day === today ? t('guide.today') : index > 0 && days[index - 1] === today ? t('guide.tomorrow') : weekdayFormat.format(day),
              // Each day says its date beside its name ("Today  Wed, Oct 21", "Friday  Oct 23").
              description: (day === today || index > 0 && days[index - 1] === today ? shortDayFormat : monthDayFormat).format(day)})),
            onChange: value => {const day = days.find(day => String(day) === value);if (day === undefined) return;
              if (day === today) setStart(guideNowStart(serverNow(), spanMs, range)); else moveTo(dayPrimeTime(day, timezone));}}}
          sort={{value: search.sort === 'name' ? 'name' : 'number', options: [{value: 'number', label: t('channels.sortNumber')}, {value: 'name', label: t('channels.sortName')}],
            onChange: sort => {if (sort === 'number' || sort === 'name') navigate({sort});}}}
          notice={guideNotice}
          problem={snapshot.channelsError ? <StateView variant="page" title={t('guide.tileFailed')} primary={{id: 'retry', label: t('next.states.tryAgain'), onPress: () => {if (lease.life.current()) lease.bindings.store.retry();}}}/> : undefined}
          empty={noChannels ? <StateView variant="page" title={t('channels.noSourcesTitle')} body={t('web.live.noSourcesOwner')}
            primary={{id: 'settings', label: t('web.live.setUpChannels'), onPress: () => {if (context.isCurrent()) void router.navigate({to: '/settings', search: {scope: 'server', section: 'live'}});}}}/> : snapshot.total === 0 ? <StateView variant="page" title={t('guide.filterEmpty', {filter: search.group ?? (search.favorites ? t('channels.favorites') : search.q ?? t('channels.all'))})}
            primary={{id: 'all', label: t('channels.showAll'), onPress: () => navigate({group: undefined, favorites: undefined, q: undefined})}}/> : undefined}
          view={view} onViewChange={view => {if (context.isCurrent()) {remember(view);navigate({view});}}}
          time={{earlier: t('guide.earlier'), now: t('guide.now'), later: t('guide.later'), onEarlier: () => moveTo(start - 2 * 60 * 60_000), onNow: () => setStart(guideNowStart(serverNow(), spanMs, range)), onLater: () => moveTo(start + 2 * 60 * 60_000)}}
          span={{start, end, now, scale, column, rowHeight, timezone}}
          rows={rows} total={total}
          selected={currentSelection ? {channelKey: channelKey(currentSelection.selection.channel), channelId: currentSelection.selection.channel.id, ...(currentSelection.selection.programme ? {programmeId: currentSelection.selection.programme.id} : {})} : undefined}
          onSelect={selectCell}
          channelMenu={channelMenu}
          onVisibleWindow={onVisibleWindow} onRetry={retryRows}/>}
    {currentSelection && <ProgrammePanel key={JSON.stringify([currentSelection.selection.lease.id, currentSelection.selection.channel.sourceId, currentSelection.selection.channel.id, currentSelection.selection.programme?.id, currentSelection.selection.programme?.start])} context={lease.screen} admission={currentSelection.admission} channel={currentSelection.selection.channel} programme={currentSelection.selection.programme}
      now={now} timezone={timezone} open initialSeriesOpen={currentSelection.selection.openSeries} onClose={() => closeSelection(currentSelection.selection)}
      onWatch={onPlay ? () => onPlay(currentSelection.selection.channel, currentSelection.admission) : undefined} onChanged={onChanged} onViewRecordings={() => openRecordings(currentSelection.selection)}/>}
  <ToastHost toast={visibilityToast?.lease === lease && lease?.life.current() && lease.routeCurrent() ? visibilityToast.toast : null} onDismiss={() => setVisibilityToast(undefined)}/></>;
}
const recordingsNav: RecordingsNavigation = {state: () => router.state.location.state, back: () => router.history.back(),
  // The router's history state is typed for its own keys; ours is one extra flag on the same object.
  navigate: ({state, ...options}) => router.navigate({to: '/live', ...options, ...(state ? {state: state as never} : {})})};
const enterRecordings = (search: LiveScreenSearch, dvr: RecordingsView) => enterRecordingsPage(recordingsNav, search, dvr);
const leaveRecordings = (search: LiveScreenSearch) => leaveRecordingsPage(recordingsNav, search);
function LiveRouteScreen() {
  const captured = useProtectedWebScreenContext();
  const search = parseLiveScreenSearch(useSearch({from: '/live'}));
  const openView = (dvr: RecordingsView) => {if (captured) void enterRecordings(search, dvr).catch(() => {});};
  const openGuide = () => {if (captured) void leaveRecordings(search).catch(() => {});};
  if (!captured) return null;
  if (search.tab !== 'recordings') return <BoundLive captured={captured}/>;
  const view = search.dvr ?? 'upcoming';
  const everyone = search.scope === 'everyone';
  // Everyone's recordings, or this profile's own: kept in the address, so it holds across the tabs.
  const openScope = (nextEveryone: boolean) => {
    const {scope: _scope, ...rest} = search;
    if (captured) void enterRecordings(nextEveryone ? {...rest, scope: 'everyone'} : rest, view).catch(() => {});
  };
  if (view === 'rules') return <SeriesRulesEntry captured={captured} everyone={everyone} onView={openView} onScope={openScope} onGuide={openGuide}/>;
  const shown = view === 'recorded' || view === 'history' || view === 'storage' ? view : 'upcoming';
  return <RecordingsScreen captured={captured} view={shown} everyone={everyone} onView={openView} onScope={openScope} onGuide={openGuide}/>;
}
export default defineWebScreen({id: 'live', component: LiveRouteScreen, validateSearch: parseLiveScreenSearch});
