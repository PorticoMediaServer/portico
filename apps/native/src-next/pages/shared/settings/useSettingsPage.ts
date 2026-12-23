import {readOwnerAwayLimit} from '../../../../../../packages/client-core/src/owner-settings-policy';
import {readServerUpdates, updatePillShown} from '../../../../../../packages/client-core/src/server-admin/server-updates';
import {useTVVoiceSearch} from '../../../screens/settings-live/use-tv-voice-search';
import {tvGroupEdges, tvSettingsResultGroups} from '../../../screens/settings-live/tv-settings-focus';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {AppState, Keyboard, Platform, type ScrollView, type View} from 'react-native';
import {getCachedNativeFacts} from '../../../platform/capabilities-cache';
import {settingsStructure, settingsRowId, searchSettings, findSettingsPage, type SettingsPage} from '../../../../../../packages/client-core/src/presentation/settings-structure';
import {defaultI18n, type MessageId} from '../../../../../../packages/i18n/src';
import {useTheme} from '../../../kit/theme';
import {useCovered, useFocusRegistry, useRefusedMove, type FocusAddress, type FocusSnapshot} from '../../../kit/focus';
import type {SettingsRowTargeting} from '../../../kit/shell';
import type {NativeShellRuntime} from '../../../shell/runtime';
import {tvFocusIds} from '../../../shell/tv-focus';
import {useDestinationEntryFocus} from '../../../screens/destinations/useEntryFocus';
import type {NativeSettingsLivePorts} from '../../../screens/settings-live/ports';
import type {NativeSettingsController} from '../../../screens/settings-live/settings-controller';
import type {NativeDevicePreferences} from '../../../screens/settings-live/device-preference-consumer';
import {setNativeScreenChromeHidden} from '../../../shell/chrome';
import {useScreenBack, useScreenEntry} from '../../../kit/layout/Screen';
import {registerBack} from '../../../kit/navigation/back';
import type {NativeShellRoute} from '../../../shell/routes';
import {nativeMenuRouteAvailable} from '../../../shell/account';
import {readSettingsBinding, settingsBinding, type SettingsBindingValue} from '../../../../../../packages/client-core/src/presentation/settings-bindings';
import {settingsSpec} from '../../../../../../packages/client-core/src/presentation/settings-spec';
import {NativeLiveOwnerController} from '../../../screens/settings-live/live-owner-controller';
import {withGuardedRaw} from '../../../../../../packages/client-core/src/home-selection/list-destinations';
import {createNativeRecordingsController} from '../../../screens/settings-live/recordings-controller';
import {nativeRouteCrypto} from '../../../platform/server-connections';
import type {NativeDashboardController} from '../../../screens/settings-live/dashboard-controller';

const noFocusSubscription = () => () => {};
const noFocusSnapshot = () => 0;

/** The drawn group order wins over the structure's. */
const serverPageOrder = ['general', 'dashboard', 'history', 'libraries', 'remote-sources', 'metadata', 'segments', 'live', 'people', 'signin', 'remote', 'integrations', 'streaming', 'storage', 'troubleshooting'];


/** A page Settings can open on: Profile & account, or a server page a route names. */
export type NativeSettingsInitialPage = 'profile' | NonNullable<Extract<NativeShellRoute, {kind: 'server-settings'}>['page']>;
export type SettingsProps = {ports: NativeSettingsLivePorts; controller: NativeSettingsController; runtime: NativeShellRuntime;
  devicePreferences: NativeDevicePreferences; dashboard?: NativeDashboardController; initialPage?: NativeSettingsInitialPage; initialChannelId?: string};

export function useSettingsPage({ports, controller, runtime, devicePreferences, dashboard, initialPage}: SettingsProps) {
  const theme = useTheme(), t = runtime.text.t, registry = useFocusRegistry();
  const shell = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const navigation = ports.context.navigation, route = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot);
  const opening = useMemo(() => ({retired: false, controller, runtime, context: ports.context, route: route.route, revision: route.revision}), [controller, runtime, ports.context, route.route, route.revision]);
  const openingRef = useRef(opening);
  if (openingRef.current !== opening) openingRef.current.retired = true;
  openingRef.current = opening;
  useLayoutEffect(() => {opening.retired = false; return () => {opening.retired = true;};}, [opening]);
  const routeCurrent = useCallback(() => {
    const owns = () => !opening.retired && openingRef.current === opening && !runtime.retirementSignal?.aborted;
    if (!owns() || !controller.lifetime.current() || !owns() || !ports.context.current() || !owns() || !navigation.isCurrent() || !owns()) return false;
    const now = navigation.getSnapshot();
    // The trusted renderer may also draw Settings as a denied server-page fallback.
    // Match its actual original route; do not assume every such opening is a shell destination.
    return owns() && now.route === route.route && now.revision === route.revision && controller.lifetime.current() && owns();
  }, [controller, runtime, ports.context, navigation, route.route, route.revision, opening]);
  const settingsContext = ports.settingsContext();
  const structure = settingsStructure(settingsContext);
  const accountPages = useMemo(() => structure.headings.find(heading => heading.id === 'account')?.pages ?? [], [structure]);
  const accountSnapshot = ports.context.account;
  const activeProfileId = ports.context.session?.()?.viewer.profileId ?? ports.context.authority?.()?.profileId;
  const serverAllowed = structure.headings.some(heading => heading.id === 'server')
    && settingsContext?.isPrimary !== false
    && settingsContext?.capabilities?.manageServer !== false
    && !accountSnapshot.account.disabled
    && accountSnapshot.canManage !== false
    && accountSnapshot.capabilities?.manageServer !== false
    && (activeProfileId === undefined || accountSnapshot.account.primaryProfileId === undefined || activeProfileId === accountSnapshot.account.primaryProfileId);
  const managesServer = serverAllowed && accountSnapshot.account.role === 'owner' && settingsContext?.owner !== false;
  const compact = theme.platform === 'phone';
  // What the television itself reports, read live: HDR from the display's own modes
  // and surround from the audio output's channels. It only fills the drawn choice
  // until the viewer overrides it; it is never written to the device record.
  const [reportedOutputs, setReportedOutputs] = useState<Readonly<{hdr: boolean; surround: boolean}>>();
  useEffect(() => {
    let alive = true;
    const read = async (refresh = false) => {
      try {
        const facts = await getCachedNativeFacts<Record<string, unknown>>({refresh});
        if (!alive || !facts) return;
        const modes = facts.hdrModes && typeof facts.hdrModes === 'object' ? facts.hdrModes as Record<string, unknown> : undefined;
        const display = facts.display && typeof facts.display === 'object' ? facts.display as Record<string, unknown> : undefined;
        const audio = facts.audio && typeof facts.audio === 'object' ? facts.audio as Record<string, unknown> : undefined;
        const hdr = modes ? [modes.hdr10, modes.hlg, modes.dolbyVision].some(value => value === true)
          : typeof facts.hdr === 'boolean' ? facts.hdr : typeof display?.hdr === 'boolean' ? display.hdr : undefined;
        const channels = typeof audio?.maxOutputChannels === 'number' ? audio.maxOutputChannels
          : typeof audio?.outputNumberOfChannels === 'number' ? audio.outputNumberOfChannels : undefined;
        if (hdr === undefined || channels === undefined) return;
        setReportedOutputs({hdr, surround: channels > 2});
      } catch {}
    };
    void read();
    const subscription = AppState.addEventListener('change', value => {if (value === 'active') void read(true);});
    return () => {alive = false; subscription.remove();};
  }, []);
  // The Streaming document supplies the owner's away limit. A refused optional read
  // leaves the status out without asking for the management PIN (#595).
  const [awayLimit, setAwayLimit] = useState<SettingsBindingValue>();
  useEffect(() => {
    if (!managesServer) return;
    let alive = true;
    void controller.lifetime.request(next => readOwnerAwayLimit(ports.context.api, next))
      .then(({value: awayLimit}) => {
        const binding = settingsBinding('quality.awayLimit');
        const value = binding ? readSettingsBinding(binding, {forms: {awayLimit}}) : undefined;
        if (alive && controller.lifetime.current()) setAwayLimit(value);
      }).catch(() => {});
    return () => {alive = false;};
  }, [controller, managesServer, ports]);
  // The status uses the Away from home row's own labels for the ladder rung;
  // a value no option names stays hidden rather than printing a raw code.
  const awayLimitLabel = useMemo(() => {
    const code = awayLimit && typeof awayLimit.effective === 'string' ? awayLimit.effective : undefined;
    if (!code) return undefined;
    const page = settingsSpec.find(value => value.id === 'quality' && value.scope === 'account');
    const row = page?.groups?.flatMap(group => group.rows).find(value => value.id === 'quality.remote');
    const control = row && 'control' in row ? row.control : undefined;
    const choice = control && (control.type === 'select' || control.type === 'segmented') ? control.options?.find(value => String(value.value) === code) : undefined;
    return choice ? t(choice.label) : undefined;
  }, [awayLimit, t]);
  // The drawn group order wins over the structure's. Every listed page has
  // a native renderer. The shared structure predates its Sign-in entry.
  const serverPages = useMemo(() => {
    if (theme.isTV) return [];
    const pages = (structure.headings.find(heading => heading.id === 'server')?.pages ?? []).filter(value => value.id === 'dashboard' || value.id === 'libraries' || value.id === 'storage' || value.id === 'troubleshooting' || value.id === 'people' && ports.context.account.capabilities.managePeople || managesServer && (value.id === 'general' || value.id === 'history' || value.id === 'metadata' || value.id === 'people' || value.id === 'remote' || value.id === 'live' || value.id === 'integrations' || value.id === 'segments' || value.id === 'remote-sources' || value.id === 'streaming'));
    const signIn = settingsSpec.find(value => value.scope === 'server' && value.id === 'signin');
    if (managesServer && ports.context.account.capabilities.manageSignIn && signIn) pages.push({id: 'signin', title: signIn.title, icon: signIn.icon as SettingsPage['icon'], sections: []});
    return [...pages].sort((a, b) => {
      const left = serverPageOrder.indexOf(a.id), right = serverPageOrder.indexOf(b.id);
      return (left < 0 ? serverPageOrder.length : left) - (right < 0 ? serverPageOrder.length : right);
    });
  }, [structure, theme.isTV, managesServer, ports]);
  // Phone settings omits the profile row because the drawn profile card replaces it.
  const phoneAccountOrder = ['playback', 'reading', 'languages', 'quality', 'music', 'appearance', 'region', 'privacy', 'device'];
  const tabletAccountOrder = ['profile', 'privacy', 'playback', 'reading', 'languages', 'quality', 'music', 'appearance', 'region', 'device'];
  const tabletAccountClusters: readonly (readonly string[])[] = [['profile', 'privacy'], ['playback', 'reading', 'languages', 'quality', 'music'], ['appearance', 'region', 'device']];
  const tabletServerClusters: readonly (readonly string[])[] = [['general', 'dashboard', 'history'], ['libraries', 'remote-sources', 'metadata', 'segments'], ['live', 'people', 'signin', 'remote', 'integrations'], ['streaming', 'storage', 'troubleshooting']];
  const tabletDefaultPage = accountPages.some(value => value.id === 'playback') ? 'playback' : accountPages[0]?.id;
  // An account page (Profile & account) opens for every profile; a server page only for one that may see it.
  // A route's page opens only when this viewer has it (a server page needs its own admission).
  const opensInitial = !theme.isTV && !!initialPage && [...accountPages, ...serverPages].some(value => value.id === initialPage);
  const [selected, setSelected] = useState(() => opensInitial ? initialPage : !theme.isTV && !compact ? tabletDefaultPage : accountPages[0]?.id), [query, setQuery] = useState(''), [pushed, setPushed] = useState(!theme.isTV && (opensInitial || !compact));
  // Once the wide pane is visible, shrinking keeps that same editor on screen.
  // Explicit phone Back still returns to the hub and releases its page normally.
  useLayoutEffect(() => {if (!theme.isTV && !compact) setPushed(true);}, [compact, theme.isTV]);
  const pageState = useRef({selected, pushed, compact, television: theme.isTV});
  pageState.current = {selected, pushed, compact, television: theme.isTV};
  const viewCurrent = useCallback(() => routeCurrent() && pageState.current.selected === selected && pageState.current.pushed === pushed
    && pageState.current.compact === compact && pageState.current.television === theme.isTV, [routeCurrent, selected, pushed, compact, theme.isTV]);
  const popPage = () => {if (!viewCurrent()) return; pageState.current = {...pageState.current, pushed: false}; setPushed(false);};
  // On TV the list keeps the spec's three groups, in the drawn order; Reading is not on TV.
  const tvPageOrder = ['profile', 'privacy', 'playback', 'languages', 'quality', 'music', 'appearance', 'region', 'device', 'servers'];
  const tvPageGroups: readonly (readonly string[])[] = [
    ['profile', 'privacy'], ['playback', 'languages', 'quality', 'music'], ['appearance', 'region', 'device'], ['servers'],
  ];
  const accountOrder = theme.isTV ? tvPageOrder : compact ? phoneAccountOrder : tabletAccountOrder;
  const orderedPages = [
    ...accountOrder.flatMap(id => accountPages.filter(value => value.id === id)),
    ...accountPages.filter(value => !accountOrder.includes(value.id) && !(compact && value.id === 'profile')),
  ];
  const grouped = (pages: readonly SettingsPage[], clusters: readonly (readonly string[])[]) => {
    const seen = new Set(clusters.flat());
    const groups = clusters.map(ids => ids.flatMap(id => pages.filter(value => value.id === id))).filter(group => group.length);
    const rest = pages.filter(value => !seen.has(value.id));
    if (rest.length) groups.push(rest);
    return groups;
  };
  const [searching, setSearching] = useState(false), [searchRevision, setSearchRevision] = useState(0);
  const trackSearchFocus = theme.isTV && searching;
  useSyncExternalStore(trackSearchFocus ? registry.subscribe : noFocusSubscription, trackSearchFocus ? registry.getSnapshot : noFocusSnapshot, noFocusSnapshot);
  const voiceSearch = useTVVoiceSearch(theme.isTV && searching, controller.lifetime, setQuery, runtime.reportError);
  const [restoreRevision, setRestoreRevision] = useState(0);
  const [target, setTarget] = useState<Readonly<{opening: object; page: string; rowId: string; serial: number}>>();
  const targetSerial = useRef(0), aimedCovered = useRef<number | undefined>(undefined), covered = useCovered();
  const pageScroll = useRef<ScrollView>(null), pageViewport = useRef<Readonly<{scroll: ScrollView | null; height: number}> | undefined>(undefined);
  const liveControllers = useMemo(() => {
    if (!managesServer || theme.isTV) return undefined;
    const lifetime = controller.lifetime;
    const api = {request: <T,>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => lifetime.request(next => ports.context.api.request<T>(path, method, body, next), signal)};
    // A source's pause switch carries its revision in a header: the app's header-sending call, guarded by this screen.
    return {owner: new NativeLiveOwnerController(lifetime, withGuardedRaw(api, ports.context.api, () => lifetime.assert()), () => [...nativeRouteCrypto.random(24)].map(byte => byte.toString(16).padStart(2, '0')).join('')), recordings: createNativeRecordingsController(lifetime, api, ports.dvrRequestId)};
  }, [controller, ports, managesServer, theme.isTV]);
  useEffect(() => () => {liveControllers?.owner.dispose(); liveControllers?.recordings.dispose();}, [liveControllers]);
  // phone and tablet search every page this viewer has, Server pages included; TV's corpus stays the account pages (serverPages is empty there).
  const searchable = useMemo(() => ({headings: structure.headings.flatMap(heading => heading.id === 'account' ? [heading]
    : heading.id === 'server' && serverPages.length ? [{...heading, pages: serverPages}] : [])}), [structure, serverPages]);
  const matches = searchSettings(searchable, query, t);
  /** A result's address names its heading and page: open that page (a Server page by its own id), aimed at the result's row.
   * Touch: the row scrolls to the middle and flashes once. TV: search closes and the page opens
   * with the row highlighted and focused. */
  const openMatch = (address: string, rowId?: string) => {
    const found = findSettingsPage(searchable, address);
    if (!found || !viewCurrent()) return;
    // TV: closing search here is a settle too, as on Back: the field focus Android drops as the keyboard goes must not
    // reopen search before focus reaches the chosen page's row.
    if (theme.isTV) {
      settling.current = true;
      settleAim.current = {regionId: ids.surface(`settings.rows.${found.page.id}`), childId: rowId ?? ''};
      setSearching(false);
      setQuery('');
    }
    else Keyboard.dismiss();
    choose(found.page.id);
    if (rowId) setTarget({opening, page: found.page.id, rowId, serial: ++targetSerial.current});
  };
  const matchingPages = accountPages.flatMap(value => {
    const found = matches.filter(match => match.address === value.id);
    if (!found.length) return [];
    return [{...value, sections: value.sections.map(section => ({...section, advanced: false, rows: section.rows.filter(row => found.some(match => !match.rowId || match.rowId === settingsRowId(row)))})).filter(section => section.rows.length)}];
  });
  const serverPage = serverPages.find(value => value.id === selected);
  const page = serverPage ?? accountPages.find(value => value.id === selected) ?? accountPages[0];
  // The opened row belongs to the opening and page a match opened; another page (TV column focus included) or a
  // replacement opening drops it.
  const aimedHere = !!target && target.opening === opening && target.page === page?.id;
  if (target && !aimedHere) setTarget(undefined);
  const aimed = aimedHere ? target : undefined;
  // The aim as committed: a measurement answers only for the aim, opening and scroll host it was asked for. Each opening
  // (serial) is revealed once. Fabric commits the row's layout effects before this page's, so a row that asks before its
  // aim and scroll host are committed waits here and is revealed at this page's commit; it answers false, so its next
  // native layout asks again if the scroll host is still missing. It also waits for this page's scroller to report a real
  // height (on a first opening the scroller has only just mounted, and Fabric's measureLayout answers at once), and that
  // layout reveals it.
  const committedAim = useRef<typeof target>(undefined), revealedSerial = useRef<number | undefined>(undefined);
  const waitingRow = useRef<Readonly<{row: View; serial: number}> | undefined>(undefined);
  const reveal = useCallback((row: View, serial: number) => {
    if (revealedSerial.current === serial) return true;
    const aim = committedAim.current, scroll = pageScroll.current, host = scroll?.getNativeScrollRef?.(), viewport = pageViewport.current;
    if (aim?.serial !== serial || !scroll || !host || viewport?.scroll !== scroll || !(viewport.height > 0)) {waitingRow.current = {row, serial}; return false;}
    revealedSerial.current = serial; waitingRow.current = undefined;
    row.measureLayout(host, (_x, y, _width, height) => {
      if (committedAim.current !== aim || aim.opening !== openingRef.current || pageScroll.current !== scroll) return;
      scroll.scrollTo({y: Math.max(0, y - (viewport.height - height) / 2), animated: false});
    });
    return true;
  }, []);
  const revealWaiting = useCallback(() => {
    const waiting = waitingRow.current, aim = committedAim.current;
    if (waiting && waiting.serial === aim?.serial) reveal(waiting.row, waiting.serial); else waitingRow.current = undefined;
  }, [reveal]);
  useLayoutEffect(() => {committedAim.current = aimed; revealWaiting();}, [aimed, revealWaiting]);
  const pageScrollLayout = useCallback((height: number) => {pageViewport.current = {scroll: pageScroll.current, height}; revealWaiting();}, [revealWaiting]);
  // TV highlights the row and also reveals it (no flash): a row below the fold took focus but stayed out of sight.
  const rowTargeting = useMemo<SettingsRowTargeting>(() => !aimed ? {} : theme.isTV ? {highlight: aimed.rowId, flash: {rowId: aimed.rowId, serial: aimed.serial, reveal, quiet: true}}
    : {flash: {rowId: aimed.rowId, serial: aimed.serial, reveal}}, [aimed, theme.isTV, reveal]);
  const ids = useMemo(() => tvFocusIds(controller.lifetime.authority), [controller]);
  const column = ids.surface('settings.pages'), rows = ids.surface(`settings.rows.${page?.id ?? ''}`), keyboard = ids.surface('settings.keyboard'), searchField = ids.surface('settings.search');
  // TV: focus that the platform drops on the search field while Settings settles (as it opens, or as Back or a chosen result
  // closes search and the keyboard goes) does not open search, or Back could never leave it: only a move the user makes onto
  // the field does.
  // Settling ends once focus lands in Settings anywhere but the field, the keyboard or results that are going, or the side menu.
  // A result chosen in search is that settle's aim: when the dropped focus lands on the field (after the row's own entry ask
  // has landed, so that ask has stopped), the row asks again (`focusSearch`).
  const settling = useRef(true), settleAim = useRef<FocusAddress | undefined>(undefined), matchesPrefix = ids.surface('settings.matches.');
  // Track the last non-search focus location so Android TV ViewGroup focus fallbacks (when a
  // right-pane switch briefly disables while saving or a SelectRow/Modal opens/closes) never
  // hijack Settings into Search mode.
  const lastFocused = useRef<FocusSnapshot | undefined>(undefined);
  const busyRef = useRef(state.busy);
  const busyJustCleared = useRef(false);
  const busyClearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const wasBusy = busyRef.current;
    busyRef.current = state.busy;
    if (state.busy) {
      busyJustCleared.current = false;
      if (busyClearTimer.current !== undefined) {clearTimeout(busyClearTimer.current); busyClearTimer.current = undefined;}
    } else if (wasBusy) {
      busyJustCleared.current = true;
      if (busyClearTimer.current !== undefined) clearTimeout(busyClearTimer.current);
      busyClearTimer.current = setTimeout(() => {busyClearTimer.current = undefined; busyJustCleared.current = false;}, 250);
      (busyClearTimer.current as {unref?: () => void} | undefined)?.unref?.();
    }
  }, [state.busy]);
  useEffect(() => () => {
    if (busyClearTimer.current !== undefined) {clearTimeout(busyClearTimer.current); busyClearTimer.current = undefined;}
  }, []);
  // Track when an overlay (Dialog/Menu/Sheet) is open or just finished dismissing so a transient
  // UIKit or Android TV Modal focus drop onto `settings-search` never hijacks Settings into
  // Search mode before the overlay restores focus to the triggering row.
  const overlayHeld = useRef(false), overlayJustClosed = useRef(false), overlayCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const coveredRef = useRef(covered); coveredRef.current = covered;
  const registryRef = useRef(registry); registryRef.current = registry;
  const settleRaf = useRef<number | undefined>(undefined), settleGen = useRef(0);
  const cancelSettleRaf = useCallback(() => {
    settleGen.current++;
    if (settleRaf.current !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(settleRaf.current);
      settleRaf.current = undefined;
    }
  }, []);
  const revealFocusedHost = useCallback((aim: FocusAddress) => {
    if (!aim.childId) return;
    const host = registryRef.current.child?.(aim) as View | undefined, scroll = pageScroll.current, native = scroll?.getNativeScrollRef?.(), viewport = pageViewport.current;
    if (host?.measureLayout && scroll && native && viewport && viewport.height > 0)
      host.measureLayout(native as never, (_x, y, _width, height) => scroll.scrollTo({y: Math.max(0, y - (viewport.height - height) / 2), animated: false}));
  }, []);
  // Bounded settle-aim delivery for TV Search match jumps and Search exits: on Android TV,
  // unmounting the search match row drops focus onto `settings-search` before deferred
  // `useDestinationEntryFocus` rAF runs (causing it to abort), and rows under `Advanced` mount
  // one commit later. Retry cleanly across bounded frames until focus lands on the target.
  const driveSettleAim = useCallback((aim: FocusAddress, maxFrames = 12) => {
    cancelSettleRaf();
    if (typeof requestAnimationFrame !== 'function') return;
    const gen = settleGen.current;
    let frames = 0, askedFrames = 0;
    const isAtAim = (now: FocusSnapshot | undefined) =>
      aim.childId ? now?.regionId === aim.regionId && now.childId === aim.childId : now?.regionId === aim.regionId;
    const step = () => {
      if (settleGen.current !== gen) return;
      settleRaf.current = undefined;
      const currentRegistry = registryRef.current;
      if (!settling.current || settleAim.current !== aim || coveredRef.current || overlayHeld.current || currentRegistry.hasRetainedFocus?.()) return;
      if (isAtAim(currentRegistry.capture())) {
        settling.current = false; settleAim.current = undefined; revealFocusedHost(aim); return;
      }
      const ok = aim.childId ? currentRegistry.focus(aim) : currentRegistry.focusRegion(aim.regionId);
      if (ok) {askedFrames++; revealFocusedHost(aim);}
      if (isAtAim(currentRegistry.capture())) {
        settling.current = false; settleAim.current = undefined; return;
      }
      if (++frames < maxFrames && askedFrames < 4) settleRaf.current = requestAnimationFrame(step);
    };
    settleRaf.current = requestAnimationFrame(step);
  }, [cancelSettleRaf, revealFocusedHost]);
  useEffect(() => cancelSettleRaf, [cancelSettleRaf]);
  // Reset right-pane scroll when switching TV category pages (unless aimed at a specific match row)
  // so entering Audio & subtitles after scrolling Playback starts with its first control in view.
  const prevTVPageId = useRef<string | undefined>(page?.id);
  useLayoutEffect(() => {
    if (!theme.isTV) return;
    if (prevTVPageId.current !== page?.id) {
      prevTVPageId.current = page?.id;
      if (!searching && !aimed) pageScroll.current?.scrollTo({y: 0, animated: false});
    }
  }, [aimed, page?.id, searching, theme.isTV]);
  useLayoutEffect(() => {
    if (!theme.isTV) return;
    if (covered) {
      if (settling.current && settleAim.current) {settleAim.current = undefined; cancelSettleRaf();}
      return;
    }
    if (!searching && settling.current && settleAim.current) driveSettleAim(settleAim.current);
  }, [aimed, cancelSettleRaf, covered, driveSettleAim, page?.id, searching, theme.isTV]);
  useLayoutEffect(() => {
    if (!theme.isTV) return;
    const syncOverlay = () => {
      const open = registry.hasRetainedFocus?.() ?? false;
      if (overlayHeld.current && !open) {
        overlayJustClosed.current = true;
        if (overlayCloseTimer.current !== undefined) clearTimeout(overlayCloseTimer.current);
        overlayCloseTimer.current = setTimeout(() => {overlayCloseTimer.current = undefined; overlayJustClosed.current = false;}, 350);
        (overlayCloseTimer.current as {unref?: () => void} | undefined)?.unref?.();
      } else if (open) {
        overlayJustClosed.current = false;
        if (overlayCloseTimer.current !== undefined) {clearTimeout(overlayCloseTimer.current); overlayCloseTimer.current = undefined;}
      }
      overlayHeld.current = open;
    };
    syncOverlay();
    const off = registry.subscribe(() => {
      syncOverlay();
      const now = registry.capture();
      if (now && now.regionId !== searchField) lastFocused.current = now;
      if (!settling.current) return;
      if (now && now.regionId !== searchField && now.regionId !== ids.rail && !now.regionId.startsWith(keyboard) && !now.regionId.startsWith(matchesPrefix)) {
        settling.current = false; settleAim.current = undefined; cancelSettleRaf();
        return;
      }
      const aim = settleAim.current;
      if (aim && !coveredRef.current && settleRaf.current === undefined && (!now || now.regionId === searchField)) {
        const ready = aim.childId ? !!registry.child?.(aim) : !!registry.entryTarget?.(aim.regionId);
        if (ready) driveSettleAim(aim);
      }
    });
    return () => {
      off();
      if (overlayCloseTimer.current !== undefined) {clearTimeout(overlayCloseTimer.current); overlayCloseTimer.current = undefined;}
    };
  }, [cancelSettleRaf, driveSettleAim, registry, searchField, keyboard, matchesPrefix, ids, theme.isTV]);
  // Actual attached controls decide which result groups participate in the focus graph.
  // Subscribe to candidate match regions so `rightRegionId` on the TV keyboard updates reactively
  // as soon as `<SettingsPreferences>` mounts and attaches its match rows.
  const candidateMatchIdsKey = matchingPages.map(value => ids.surface(`settings.matches.${value.id}`)).join('\n');
  const candidateMatchRegions = useMemo(() => candidateMatchIdsKey ? candidateMatchIdsKey.split('\n') : [], [candidateMatchIdsKey]);
  const subscribeMatchRegions = useCallback((listener: () => void) => {
    if (!theme.isTV || !searching || !candidateMatchRegions.length) return () => {};
    if (!registry.subscribeRegion) return registry.subscribe(listener);
    const offs = candidateMatchRegions.map(regionId => registry.subscribeRegion(regionId, listener));
    return () => {offs.forEach(off => off());};
  }, [candidateMatchRegions, registry, searching, theme.isTV]);
  const readMatchRegions = useCallback(
    () => theme.isTV && searching && candidateMatchRegions.length
      ? JSON.stringify(tvSettingsResultGroups(candidateMatchRegions, registry.entryAddress))
      : '[]',
    [candidateMatchRegions, registry.entryAddress, searching, theme.isTV],
  );
  const matchRegionsKey = useSyncExternalStore(subscribeMatchRegions, readMatchRegions, () => '[]');
  const matchRegions = useMemo<readonly string[]>(() => JSON.parse(matchRegionsKey) as string[], [matchRegionsKey]);
  const matchEdges = (id: string) => tvGroupEdges(matchRegions, id, searchField);
  // A TV page's list entry leads into the page beside it: Right by the list's own edge, and OK, which has nothing to choose
  // once focus has opened the page. The page's rows can arrive after focus is on its entry (Switch server reads its servers).
  const enterRows = () => {const start = registry.entryAddress(rows); return !!start && registry.focus(start);};
  useRefusedMove('right', theme.isTV && page && !searching ? {regionId: column, childId: page.id} : undefined, enterRows);
  const enter = useScreenEntry(theme.isTV && page ? {regionId: column, childId: accountPages[0].id} : undefined, controller.lifetime.current);
  useDestinationEntryFocus({visible: theme.isTV && !searching && !aimed, intent: restoreRevision ? 'enter' : 'restore', revision: restoreRevision}, page ? {regionId: column, childId: page.id} : undefined);
  // TV: the page a match opened enters on that row. Asked once per opening and only while Settings is the top layer: an
  // opening that was covered before its row took focus never asks, then or after it is uncovered.
  if (covered && aimed) aimedCovered.current = aimed.serial;
  useDestinationEntryFocus({visible: theme.isTV && !searching && !covered && !!aimed && aimedCovered.current !== aimed.serial, intent: 'enter', revision: aimed?.serial ?? 0},
    aimed ? {regionId: rows, childId: aimed.rowId} : undefined);
  const remoteSourcesPage = !theme.isTV && page?.id === 'remote-sources', segmentsPage = !theme.isTV && page?.id === 'segments';
  const segmentBack = useRef<(() => boolean) | undefined>(undefined);
  const setSegmentBack = useCallback((handler: (() => boolean) | undefined) => {segmentBack.current = handler;}, []);
  const remoteBack = useRef<(() => boolean) | undefined>(undefined);
  const setRemoteBack = useCallback((handler: (() => boolean) | undefined) => {remoteBack.current = handler;}, []);
  const back = useCallback(() => {
    if (!viewCurrent()) return false;
    if (segmentsPage && segmentBack.current?.()) return true;
    if (remoteSourcesPage) {
      if (remoteBack.current?.()) return true;
      pageState.current = {...pageState.current, pushed: false}; setPushed(false);
      if (theme.platform !== 'phone' && accountPages[0]) {pageState.current = {...pageState.current, selected: accountPages[0].id}; setSelected(accountPages[0].id);}
      return true;
    }
    if (searching) {settling.current = true; settleAim.current = page ? {regionId: column, childId: page.id} : undefined; setSearching(false); setQuery(''); setRestoreRevision(value => value + 1); return true;}
    // Back from anywhere in the page's content (its rows, or a custom page's own panels)
    // returns to that page in the column, never out of Settings.
    const focused = (registry.attachedFocus ? registry.attachedFocus() : registry.capture())?.regionId;
    if (theme.isTV && page && focused && focused !== column && focused !== searchField && focused !== ids.rail && !focused.startsWith(keyboard)) return registry.focus({regionId: column, childId: page.id});
    if (focused === rows && page) return registry.focus({regionId: column, childId: page.id});
    if (page && page.id !== accountPages[0]?.id) {pageState.current = {...pageState.current, selected: accountPages[0].id}; setSelected(accountPages[0].id); registry.focus({regionId: column, childId: accountPages[0].id}); return true;}
    return false;
  }, [registry, column, rows, page, accountPages, searching, remoteSourcesPage, segmentsPage, theme.platform, theme.isTV, viewCurrent, searchField, keyboard, ids]);
  const account = ports.context.account.account;
  const signedIn = account.hostedAccountId
    ? t('settings.signedInWithAccount', {server: ports.serverName()})
    : t('settings.signedInAs', {server: ports.serverName(), username: account.username});
  // The drawn sheet heads the profile, then the routes this build can really open.
  const unreadNotifications = shell.unreadNotificationCount ?? 0;
  // owner-dashboard 1b/1c: on a phone the Dashboard is reached from a card above the shortcuts, not a Server row.
  const dashboardCard = compact && !theme.isTV && serverPages.some(value => value.id === 'dashboard');
  const serverGroupPages = dashboardCard ? serverPages.filter(value => value.id !== 'dashboard') : serverPages;
  // The card's Update pill: whether the server says a newer build is out, read once per showing. Any failure,
  // including an answer this app cannot read, just leaves the pill off; the catch comes after the read so nothing
  // thrown while reading the answer goes unhandled.
  const [updatePending, setUpdatePending] = useState(false);
  useEffect(() => {
    if (!dashboardCard || !managesServer) {setUpdatePending(false); return;}
    let live = true;
    void controller.lifetime.request(next => readServerUpdates(ports.context.api, next))
      .then(updates => {if (live && controller.lifetime.current()) setUpdatePending(updatePillShown(updates));})
      .catch(() => {});
    return () => {live = false;};
  }, [controller, dashboardCard, managesServer, ports]);
  const sheetShortcuts = shell.account.actions.filter(action => action.id !== 'settings').map(action => ({...action,
    onPress: () => {if (viewCurrent()) action.onPress();},
  }));
  // The compact sheet leaves through its own exit first; Back follows once it has gone.
  const [closing, setClosing] = useState(false), closingRef = useRef(false);
  const closeSettings = () => {
    if (!viewCurrent() || closingRef.current) return;
    if (!compact) {navigation.back(ports.context.authority()); return;}
    closingRef.current = true; setClosing(true);
  };
  const finishClose = () => {if (closingRef.current && viewCurrent()) navigation.back(ports.context.authority());};
  // A pushed Server page covers the shell chrome, as the frames draw it; phone only.
  useEffect(() => {
    setNativeScreenChromeHidden('settings-sheet', compact);
    return () => setNativeScreenChromeHidden('settings-sheet', false);
  }, [compact]);
  useScreenBack(runtime, back, theme.isTV, {kind: 'settings'});
  // NT-4 / TVF-A4: a tablet draws Settings as a page, not a sheet, so no overlay owns Back there. The same
  // ladder runs as this page's Back step: a Remote sources wizard step, then search, then the page; then the shell.
  useLayoutEffect(() => !theme.isTV && !compact ? registerBack(back, {scope: 'page', active: viewCurrent}) : undefined, [back, compact, theme.isTV, viewCurrent]);
  if (!page) throw new Error('native_settings_structure_empty');
  // Libraries and Live TV draw their own pages and own their scrolling; they are not
  // stacks of rows inside the generic Settings body.
  const librariesPage = !theme.isTV && page.id === 'libraries';
  const livePage = !theme.isTV && page.id === 'live' && liveControllers !== undefined;
  const troubleshootingPage = !theme.isTV && page.id === 'troubleshooting';
  const storagePage = !theme.isTV && page.id === 'storage';
  const integrationsPage = !theme.isTV && page.id === 'integrations';
  const generalPage = !theme.isTV && page.id === 'general';
  const streamingPage = !theme.isTV && page.id === 'streaming';
  const peoplePage = !theme.isTV && page.id === 'people';
  const signInPage = !theme.isTV && page.id === 'signin';
  const metadataPage = !theme.isTV && page.id === 'metadata';
  const historyPage = !theme.isTV && page.id === 'history';
  const remoteAccessPage = !theme.isTV && page.id === 'remote';
  // Medium and expanded Settings draw the owner Dashboard as a Settings page; phone keeps
  // its dedicated pushed Dashboard route.
  const dashboardPage = !theme.isTV && !compact && page.id === 'dashboard' && dashboard !== undefined;
  const dashboardDenied = useCallback(() => {
    if (!viewCurrent()) return;
    const first = accountPages[0]?.id;
    if (first) {pageState.current = {...pageState.current, selected: first}; setSelected(first);}
  }, [accountPages, viewCurrent]);
  const leaveServerPage = () => {if (!viewCurrent()) return; const first = accountPages[0]?.id; if (first) {pageState.current = {...pageState.current, selected: first}; setSelected(first); registry.focus({regionId: column, childId: first});}};
  const choose = (id: string) => {if (!viewCurrent()) return; pageState.current = {...pageState.current, selected: id, pushed: !theme.isTV}; setSelected(id); setTarget(undefined); if (!theme.isTV) setPushed(true);};
  const phoneBack = () => {if (!viewCurrent()) return; if (!remoteSourcesPage || !remoteBack.current?.()) popPage();};
  const viewerRole = managesServer ? 'owner' as const
    : serverAllowed && accountSnapshot.account.role === 'admin' ? 'administrator' as const
    : 'member' as const;
  const customPage = dashboardPage || remoteSourcesPage;
  const accountGroups = compact ? [orderedPages] : grouped(orderedPages, theme.isTV ? tvPageGroups : tabletAccountClusters);
  const serverGroups = grouped(serverGroupPages, compact ? [] : tabletServerClusters);
  const focusSearch = () => {
    if (!theme.isTV || searching) return;
    if (overlayHeld.current || overlayJustClosed.current || registry.hasRetainedFocus?.()) return;
    if (settling.current) {
      const aim = settleAim.current;
      if (aim) driveSettleAim(aim);
      return;
    }
    // On TV, the ONLY deliberate D-pad path into `settings-search` when not searching is pressing
    // Up from the top item of the left category column (`orderedPages[0]`). Any other focus drop
    // onto `settings-search` (e.g. pressing Right from a non-top category like Audio & subtitles,
    // Android ViewGroup fallback on switch toggle/modal transition, or coming from right-pane rows
    // or the rail) must NEVER hijack into Search — restore focus cleanly instead.
    const prior = lastFocused.current;
    const topColumnId = orderedPages[0]?.id;
    const allowedFromColumnTop = !!prior && prior.regionId === column && (topColumnId === undefined || prior.childId === topColumnId);
    if (busyRef.current || busyJustCleared.current || !allowedFromColumnTop) {
      const priorSnapshot = prior && prior.regionId !== searchField ? prior : undefined;
      const columnFallback = page ? {regionId: column, childId: page.id} : undefined;
      if ((priorSnapshot || columnFallback) && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (overlayHeld.current || registry.hasRetainedFocus?.()) return;
          if (priorSnapshot?.regionId === column) {
            if (!registry.focus(priorSnapshot)) registry.focusRegion?.(column);
            return;
          }
          if (priorSnapshot) {
            if (!registry.restore?.(priorSnapshot) && !registry.focus(priorSnapshot)) {
              if (!registry.focusRegion?.(rows) && columnFallback) registry.focus(columnFallback);
            }
            return;
          }
          if (columnFallback && !registry.focus(columnFallback)) registry.focusRegion?.(column);
        });
      }
      return;
    }
    setSearching(true);
    setSearchRevision(value => value + 1);
  };
  const openDashboard = () => {if (viewCurrent()) navigation.open({kind: 'server-dashboard'}, ports.context.authority());};
  // On TV the More group lists Notifications and Watch Together under Switch server. They open their own routes, so
  // focusing one leaves the page shown as it is.
  const tvMoreLinks = theme.isTV ? ([
    {id: 'notifications', title: 'notifications.title', icon: 'i-bell', route: {kind: 'notifications'}},
    {id: 'together', title: 'entry.group.together', icon: 'i-people', route: {kind: 'together'}},
  ] as const).filter(link => nativeMenuRouteAvailable(link.route)) : [];
  const openTVLink = (route: NativeShellRoute) => {if (viewCurrent()) navigation.open(route, ports.context.authority());};
  const openServerPage = (id: string) => {
    if (id === 'dashboard' && (dashboard === undefined || compact)) openDashboard(); else choose(id);
  };
  const sheetChanged = (open: boolean, reason: string) => {
    if (open || !viewCurrent() || closingRef.current) return;
    if (pushed && (reason === 'back' || reason === 'escape')) {
      if (!segmentsPage || !segmentBack.current?.()) phoneBack();
    } else closeSettings();
  };
  return {theme, t, shell, state, ids, page, compact, pushed, query, setQuery, searchRevision, searching, searchField, keyboard, rows, column,
    selectPage: setSelected, choose, enterRows, focusSearch, tvMoreLinks, openTVLink, sheetShortcuts, unreadNotifications, accountGroups,
    serverGroups, orderedPages, enter, openMatch,
    matches, matchingPages, matchRegions, matchEdges, voiceSearch, sheetChanged, closing, closeSettings, finishClose, phoneBack, signedIn,
    serverPage, viewerRole, dashboardCard, dashboardDenied, openDashboard, openServerPage, updatePending, leaveServerPage, setRemoteBack, setSegmentBack,
    librariesPage, livePage, troubleshootingPage, storagePage, integrationsPage, generalPage, streamingPage, segmentsPage, peoplePage,
    signInPage, metadataPage, historyPage, remoteSourcesPage, remoteAccessPage, dashboardPage, customPage, liveControllers,
    pageScroll, pageScrollLayout, rowTargeting, aimed, reportedOutputs, awayLimitLabel};
}
