import {useListeningCoverPublication} from '../kit/dock/ListeningCoverBridge';
import {usePlayerMorphPublication} from '../kit/dock/PlayerMorphBridge';
import {InitialPicturePresentation} from '../kit/dock/InitialPicturePresentation';
import {initialPictureKey} from '../kit/dock/initial-picture-model';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {View, useWindowDimensions} from 'react-native';
import {GestureDetector} from 'react-native-gesture-handler';
import Animated, {useAnimatedStyle} from 'react-native-reanimated';
import {sameFence, type PlaybackFence} from '../../../../packages/player-core/src';
import type {V1QueueEditIntent} from '../../../../packages/client-core/src/playback-v1/v1-queue-player';
import {realArtworkUrl} from '../../../../packages/client-core/src/image-meta';
import {useTheme} from '../kit/theme';
import {focusTestID} from '../kit/focus';
import {tvFocusIds} from './tv-focus';
import {DockHost, PlayerMorph, bindNativeDock, usePlayerMorph, type DockPresentation,type CastDockBinding} from '../kit/dock';
import {commandIsCurrent, currentOccupant, dockBarFrame, dockVideoArtEstimate, expandedVideoFrameEstimate, listeningPlayPauseCommand, liveWaitingIdentity, playbackPosition, sameDockStateStructure} from '../kit/dock/model';
import type {DockHostProps} from '../kit/dock/types';
import {useTVKeyEvent} from '../platform/tv-keys';
import {tvPlayPauseTogglesListening} from '../platform/tv-play-pause';
import {useTVPlayPauseOwner} from '../platform/tv-play-pause-owner';
import {StartingDock} from '../kit/dock/StartingDock';
import {StartTimedOut} from './StartTimedOut';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {ListeningPageBackground, ListeningPagePreview} from '../kit/player/ListeningSurface';
import {AudioPlayerPage} from '../pages/touch/player/AudioPlayerPage';
import {TVListeningRoute} from '../pages/tv/player/ListeningRoute';
import type {NowPlayingScreenProps} from '../pages/shared/player/audio-player';
import {NowPlayingLyrics} from '../kit/player/NowPlayingLyrics';
import type {LyricsTarget} from '../../../../packages/client-core/src/lyrics';
import {musicSignalView} from '../screens/destinations/music/signal-path-model';
import {NativeListeningNotice} from '../kit/player/ListeningNotice';
import {NativePlayOnSheets} from '../kit/player/PlayOnSheets';
import {useListeningSong} from './use-listening-song';
import {nativeMusicSignal} from '../screens/destinations/music/signal-facts';
import {captureListeningOpening, expandedListeningOccupant, localListeningOccupant, type ListeningPaintOpening} from './listening-presentation';
import {nativeEqualizer} from '../platform/playback/equalizer';
import type {NativeSleepChoice} from '../platform/playback/types';
import {listeningNoticeKey} from '../../../../packages/client-core/src/audio-effects';
import {playbackIdentity} from '../../../../packages/client-core/src/presentation/kit-model';
import type {NativeShellRuntime} from './runtime';
import {authorityKey, sameAuthority, type ShellAuthority} from './model';
import {createStructuralSnapshotReader, dockSuppressedForRoute, nativeShellBackTransition, sameShellPlaybackStructure, tvStartingFullScreen, type NativeShellBounds, type NativeShellPlaybackAdapter, type NativeShellPlaybackSnapshot} from './playback';
import {watchSlotInHost, watchSlotIsCurrent} from './watch-slot-layout';
import type {NativeExpandedVideoSlot, NativeWatchReader} from './watch-outlet';
import {TVStartFailure} from './TVStartFailure';
import {TouchPlaybackPreparation} from './TouchPlaybackPreparation';
import {TouchStartFailure} from './TouchStartFailure';
import {TVPlaybackPreparation} from './TVPlaybackPreparation';
import {registerBack} from '../kit/navigation/back';

const noListeningSubscribe = () => () => {};
const noListeningNavigation = () => undefined;
const noPlayOnState = () => undefined;
/** The pushed route as identity, for a lease that only belongs to the page that opened it. */
const listeningRouteKey = (route: Readonly<{kind: string}> | undefined) => route ? JSON.stringify(route) : '';

/** Lives above route/tab contents. A stable Surface type keeps the actual native view mounted. */
export function NativePlaybackLayer({adapter, runtime, authority, contentInset, tvRailExpanded = false, onTVListeningPresenceChange}: {adapter: NativeShellPlaybackAdapter; runtime: NativeShellRuntime; authority: ShellAuthority; contentInset?: number; tvRailExpanded?: boolean; onTVListeningPresenceChange?: (present: boolean) => void}) {
  const readSnapshot = useMemo(
    () => typeof createStructuralSnapshotReader === 'function' && typeof sameShellPlaybackStructure === 'function'
      ? createStructuralSnapshotReader(adapter.getSnapshot, sameShellPlaybackStructure)
      : adapter.getSnapshot,
    [adapter],
  );
  const snapshot = useSyncExternalStore(adapter.subscribe, readSnapshot);
  const progressSource = useMemo(() => ({
    subscribe: adapter.subscribeTime ?? adapter.subscribe,
    getPositionSeconds: () => {
      const current = adapter.getSnapshot();
      return current.dock.remote?.positionSeconds ?? adapter.getPositionSeconds?.() ?? current.dock.local?.positionSeconds ?? current.playback.positionSeconds ?? 0;
    },
  }), [adapter]);
  const {width, height} = useWindowDimensions(), theme = useTheme(), insets = useSafeAreaInsets();
  // A real server preparation can precede any output fence or session. Its
  // original start owns this status; capacity refusals keep their own surface.
  const preparation = theme.isTV && snapshot.retired === false && sameAuthority(snapshot.authority, authority)
    && !snapshot.startFailure && !snapshot.capacityWait ? snapshot.playback.preparation : undefined;
  const watch = runtime.watch;
  const subscribeWatch = useCallback((listener: () => void) => watch ? watch.subscribe(listener) : () => {}, [watch]);
  const readWatchSlot = useCallback(() => watch?.getSnapshot(), [watch]);
  const watchSlot = useSyncExternalStore(subscribeWatch, readWatchSlot);
  const subscribeSubtitleInset = useCallback((listener: () => void) => watch?.subscribeSubtitleInset ? watch.subscribeSubtitleInset(listener) : () => {}, [watch]);
  const readSubtitleInset = useCallback(() => watch?.getSubtitleInset?.() ?? 0, [watch]);
  const subtitleBottomInset = useSyncExternalStore(subscribeSubtitleInset, readSubtitleInset);
  const subscribeSubtitleTopInset = useCallback((listener: () => void) => watch?.subscribeSubtitleTopInset ? watch.subscribeSubtitleTopInset(listener) : () => {}, [watch]);
  const readSubtitleTopInset = useCallback(() => watch?.getSubtitleTopInset?.() ?? 0, [watch]);
  const subtitleTopInset = useSyncExternalStore(subscribeSubtitleTopInset, readSubtitleTopInset);
  const window = useMemo(() => ({width, height}), [width, height]);
  const windowFrame = useMemo(() => ({x: 0, y: 0, width, height}), [width, height]);
  const currentWindow = useRef(window), currentWatch = useRef(watch); currentWindow.current = window; currentWatch.current = watch;
  const local = snapshot.dock.local, docked = !!local && !local.expanded;
  const fence = snapshot.fence;
  const navigation = runtime.navigation;
  const navigationState = useSyncExternalStore(navigation?.subscribe ?? noListeningSubscribe, navigation?.getSnapshot ?? noListeningNavigation);
  const dockSuppressed = !theme.isTV && (typeof dockSuppressedForRoute === 'function' ? dockSuppressedForRoute(navigationState?.route) : false);
  const [dockMeasurement, setDockMeasurement] = useState<Readonly<{fence: PlaybackFence; window: Readonly<{width: number; height: number}>; bounds: NativeShellBounds}>>();
  const isVideo = !!fence && !!local && sameFence(local.fence, fence) && (local.kind === 'video' || local.kind === 'live');
  const expandedVideoFence = useRef<PlaybackFence | undefined>(undefined);
  if (isVideo && !docked) expandedVideoFence.current = fence;
  else if (!isVideo || !sameFence(expandedVideoFence.current, fence)) expandedVideoFence.current = undefined;
  // A docked picture is only real at a slot measured for THIS fence and window
  // size. An old slot from another orientation or source must never stand in.
  const dockSlot = dockMeasurement && fence && sameFence(dockMeasurement.fence, fence)
    && dockMeasurement.window.width === window.width && dockMeasurement.window.height === window.height ? dockMeasurement.bounds : undefined;
  const [hostSize, setHostSize] = useState<Readonly<{width: number; height: number}>>();
  const dockSpace = hostSize && Math.abs(hostSize.width - window.width) <= 1 ? hostSize : window;
  const estimatedDockFrame = useMemo(
    () => dockVideoArtEstimate(theme.isTV ? 'tv' : theme.platform ?? 'phone', dockSpace, insets.bottom, contentInset),
    [theme.isTV, theme.platform, dockSpace, insets.bottom, contentInset],
  );
  // While collapsing an already-expanded video on touch, keep the live picture
  // visible and glide smoothly toward the estimated dock art slot until MediaBar
  // measures its settled native art slot. A video that starts docked from idle
  // (never expanded) still waits for its measured dockSlot.
  const collapsingVideo = isVideo && docked && !theme.isTV && !dockSuppressed && dockSlot === undefined
    && !!expandedVideoFence.current && sameFence(expandedVideoFence.current, fence) && estimatedDockFrame !== undefined;
  // Only the current occupant's own video/live item has a picture. Audio and an
  // empty dock keep the SAME mounted Surface, ref and owner (unmounting disposes
  // the runtime), but they have no picture to paint, measure, produce or drag.
  // Suppressed touch routes (PIN keypad, reader, live channel, server switch) also
  // hide the docked picture while keeping the persistent Surface mounted.
  const pictureFence = isVideo && (!docked || dockSlot !== undefined || collapsingVideo) && !(docked && dockSuppressed) ? fence : undefined;
  const hostLayoutNow = useRef(0);
  const host = useRef<View>(null), slot = useRef<NativeShellBounds | undefined>(undefined), slotRevision = useRef(0);
  const watchRevision = useRef(0), lastExpandedFrame = useRef<Readonly<{window: Readonly<{width: number; height: number}>; bounds: NativeShellBounds}> | undefined>(undefined);
  const [expandedMeasurement, setExpandedMeasurement] = useState<Readonly<{reader: NativeWatchReader; slot: NativeExpandedVideoSlot; host: View; bounds: NativeShellBounds}>>();
  const expandedBounds = watch && expandedMeasurement?.reader === watch && expandedMeasurement.slot === watchSlot
    && expandedMeasurement.host === host.current && watchSlotIsCurrent(watchSlot, authority, snapshot.fence, window) ? expandedMeasurement.bounds : undefined;
  if (expandedBounds) lastExpandedFrame.current = {window, bounds: expandedBounds};
  const matchedLastExpanded = lastExpandedFrame.current && lastExpandedFrame.current.window.width === window.width
    && lastExpandedFrame.current.window.height === window.height ? lastExpandedFrame.current.bounds : undefined;
  const fallbackExpandedFrame = useMemo(() => expandedVideoFrameEstimate(window, insets.top, theme.isTV), [window, insets.top, theme.isTV]);
  // A real outlet with no current measurement must never promote a watch
  // picture to the full window. Retain internal morph geometry scoped to the
  // current window size so orientation changes while docked never reuse a stale rect.
  const fullFrame = watch ? expandedBounds ?? matchedLastExpanded ?? fallbackExpandedFrame : windowFrame;
  const expandedReady = !watch || expandedBounds !== undefined;
  const initialGeometry = useRef<{key: object; frame: NativeShellBounds} | undefined>(undefined);
  const offeredInitial = snapshot.initialPresentation;
  if (!offeredInitial || initialGeometry.current?.key !== offeredInitial.key) initialGeometry.current = undefined;
  if (offeredInitial && expandedBounds && !docked && fence && sameFence(offeredInitial.fence, fence)) initialGeometry.current = {key: offeredInitial.key, frame: expandedBounds};
  const alive = useRef(true);
  // The touch listening surface's guarded controls own a lease over the player opening and the
  // real pushed page it belongs to. The lease is published only while that surface is open,
  // aborted when the page or the opening leaves, and renewed on return with fresh handlers.
  // It never keys on the output fence: a retry's own intentional new output must survive it,
  // and the core still fences the failed output it replaces.
  const listeningOpen = local?.expanded === true && (local.kind === 'music' || local.kind === 'audiobook');
  const returnedListening = useRef<PlaybackFence | undefined>(undefined);
  const listeningOpenRef = useRef(listeningOpen); listeningOpenRef.current = listeningOpen;
  // The page this opening belongs to: captured when the surface opens, so a route change aborts
  // the lease and only returning to that same page renews it (with a fresh controller).
  const openingRoute = useRef(''), wasListening = useRef(false);
  if (listeningOpen && !wasListening.current) openingRoute.current = listeningRouteKey(navigationState?.route);
  else if (listeningOpen && openingRoute.current === '' && navigationState) openingRoute.current = listeningRouteKey(navigationState.route);
  wasListening.current = listeningOpen;
  const [listeningLease, setListeningLease] = useState<Readonly<{controller: AbortController; revision: number; authority: ShellAuthority}>>();
  useLayoutEffect(() => {
    if (!listeningOpen || !navigation || !navigationState || listeningRouteKey(navigationState.route) !== openingRoute.current) {setListeningLease(undefined); return;}
    const controller = new AbortController();
    setListeningLease({controller, revision: navigationState.revision, authority});
    return () => controller.abort();
  }, [listeningOpen, navigation, navigationState, authority]);
  const listeningLifetime = useMemo(() => listeningLease ? {signal: listeningLease.controller.signal,
    isCurrent: () => alive.current && listeningOpenRef.current && !listeningLease.controller.signal.aborted
      && sameAuthority(authority, listeningLease.authority) && navigation?.getSnapshot().revision === listeningLease.revision} : undefined,
    [listeningLease, authority, navigation]);
  const listeningFence = listeningOpen && local.kind === 'music' && sameAuthority(snapshot.authority, authority) ? local.fence : undefined;
  const listeningSongCurrent = useCallback(() => {
    if (!listeningLifetime || !listeningFence) return false;
    const live = adapter.getSnapshot();
    return listeningLifetime.isCurrent() && sameFence(live.fence, listeningFence);
  }, [adapter, listeningFence, listeningLifetime]);
  const listeningSong = useListeningSong(runtime.listeningSongDetail, listeningFence, listeningLifetime, listeningSongCurrent);
  const localListening = snapshot.fence?.kind === 'local';
  const listeningPorts = useMemo(() => {
    const lifetime = listeningLifetime;
    if (!lifetime) return undefined;
    return {
      policyLifetime: lifetime,
      ...(adapter.listeningRead ? {audiobook: {
        read: (fence: PlaybackFence) => {
          const current = adapter.getSnapshot();
          if (lifetime.signal.aborted || !lifetime.isCurrent() || !current.fence || !sameFence(current.fence, fence)) return;
          return adapter.listeningRead!(fence, lifetime);
        },
        subscribe: adapter.subscribe,
        setRate: (fence: PlaybackFence, rate: number) => {
          const current = adapter.getSnapshot();
          if (lifetime.signal.aborted || !lifetime.isCurrent() || !current.fence || !sameFence(current.fence, fence)) return;
          adapter.setRate(fence, rate);
        },
        bookChapters: (fence: PlaybackFence) => {
          const current = adapter.getSnapshot();
          if (lifetime.signal.aborted || !lifetime.isCurrent() || !current.fence || !sameFence(current.fence, fence)) return null;
          return current.bookChapters ?? null;
        },
        ...(adapter.playBookChapter ? {playBookChapter: async (fence: PlaybackFence, chapterId: string) => {
          const current = adapter.getSnapshot();
          if (lifetime.signal.aborted || !lifetime.isCurrent() || !current.fence || !sameFence(current.fence, fence)) return;
          await adapter.playBookChapter!(fence, chapterId);
        }} : {}),
        ...(adapter.setSleepTimer && !localListening ? {setSleepTimer: async (fence: PlaybackFence, choice: NativeSleepChoice) => {
          const current = adapter.getSnapshot();
          if (lifetime.signal.aborted || !lifetime.isCurrent() || !current.fence || !sameFence(current.fence, fence)) return;
          await adapter.setSleepTimer!(fence, choice);
        }} : {}),
      }} : {}),
      ...(adapter.retry ? {retry: {enabled: snapshot.capabilities.retry === true,
        run: (fence: PlaybackFence) => {void adapter.retry!(fence, lifetime).catch(runtime.reportError);}}} : {}),
      ...(runtime.playOn && snapshot.capabilities.cast ? {playOn: {enabled: true, open: (fence: PlaybackFence, anchorRef?: React.RefObject<View | null>) => {
        const current = adapter.getSnapshot();
        if (!lifetime.isCurrent() || current.capabilities.cast !== true || !current.fence || !sameFence(current.fence, fence)) return;
        runtime.playOn?.open(anchorRef);
      }}} : {}),
      ...(adapter.editQueue ? {queueEdit: {enabled: snapshot.capabilities.queueEdit === true, lease: lifetime,
        apply: (fence: PlaybackFence, intent: V1QueueEditIntent, queueId: string, expectedRevision: string) => {
          const current = adapter.getSnapshot();
          if (!lifetime.isCurrent() || current.capabilities.queueEdit !== true || !current.fence || !sameFence(current.fence, fence)) return;
          void adapter.editQueue!(fence, {queueId, expectedRevision, intent}, lifetime).catch(runtime.reportError);
        }}} : {}),
    };
  }, [listeningLifetime, localListening, adapter, snapshot.capabilities.retry, snapshot.capabilities.cast, snapshot.capabilities.queueEdit, runtime]);
  const playOn = runtime.playOn;
  const playOnState = useSyncExternalStore(playOn?.subscribe ?? noListeningSubscribe, playOn?.getSnapshot ?? noPlayOnState);
  const action = useMemo(() => {
    const bound=bindNativeDock(adapter,playOn?{remote:async command=>{await playOn.command(command.type,command.positionSeconds,command.remote.id,playOnState?.cast?.control);}}:{});
    return async (command: Parameters<typeof bound>[0]) => {
      if(command.fence.kind==='cast-view'){
        if(!playOn?.cast.viewIsCurrent(command.fence)||!command.remote)return false;
        await playOn.command(command.type,command.positionSeconds,command.remote.id,command.fence);return true;
      }
      // Cast custody cannot restore the sender's old queue. Continue here is an
      // explicit admitted start of the receiver's actual reported leaf instead.
      if(playOn&&command.type==='continue-here'&&command.remote&&adapter.dock.getSnapshot().remote?.kind==='cast'){
        if(!commandIsCurrent(adapter.dock,command))return false;
        await playOn.command(command.type,command.positionSeconds,command.remote.id,playOnState?.cast?.control);return true;
      }
      return bound(command);
    };
  }, [adapter, playOn,playOnState?.cast?.control]);
  const effectiveDockFrame = dockSlot ?? (pictureFence ? estimatedDockFrame : undefined) ?? fullFrame;
  // Track 1:1 with finger travel between expanded and docked picture centers (min 240 pt in landscape).
  const morphTravel = Math.max(240, Math.abs(
    (effectiveDockFrame.y + effectiveDockFrame.height / 2) - (fullFrame.y + fullFrame.height / 2),
  ));
  const morph = usePlayerMorph({docked, fence: snapshot.fence, dockMotionHosted: true, travel: morphTravel, onRelease: (collapse, original, fromDocked) => {
    const current = adapter.getSnapshot();
    if (!alive.current || !sameAuthority(current.authority, authority) || !sameFence(current.fence, original)
      || !current.dock.local || (!current.dock.local.expanded) !== fromDocked) return;
    void adapter.onTransition(collapse ? adapter.dock.collapse(original) : adapter.dock.expand(original)).catch(runtime.reportError);
  }});
  const audioFence = !theme.isTV && !snapshot.dock.remote && fence && local && (local.kind === 'music' || local.kind === 'audiobook') && sameFence(local.fence, fence) ? fence : undefined;
  const coverOpening = useRef<ListeningPaintOpening<typeof navigationState> | undefined>(undefined);
  coverOpening.current = captureListeningOpening(coverOpening.current, !theme.isTV && listeningOpen, navigationState);
  const coverOpeningKey = coverOpening.current.key, coverScope = coverOpening.current.scope;
  const coverCurrent = useCallback(() => {
    if (runtime.retirementSignal?.aborted) return false;
    const current = adapter.getSnapshot();
    return alive.current && coverOpening.current?.key === coverOpeningKey && !current.retired && !current.dock.remote && sameAuthority(current.authority, authority) && !!audioFence && sameFence(current.fence, audioFence)
      && (!navigation || navigation.getSnapshot() === coverScope);
  }, [adapter, authority, audioFence, navigation, coverScope, runtime.retirementSignal, coverOpeningKey]);
  const coverSubscribe = useCallback((listener: () => void) => {
    const original = runtime.retirementSignal;
    if (original?.aborted) return () => {};
    // A same-fence source retirement need not publish a navigation revision or
    // replace this memoised UI binding. Observe its original playback owner too.
    const unsubscribePlayback = adapter.subscribe(listener);
    const unsubscribe = navigation?.subscribe(listener);
    let ended = false;
    const off = () => {if (ended) return; ended = true; try {unsubscribe?.();} finally {unsubscribePlayback();}};
    const retire = () => {off(); listener();};
    original?.addEventListener('abort', retire, {once: true});
    if (original?.aborted) retire();
    return () => {original?.removeEventListener('abort', retire); off();};
  }, [adapter, navigation, runtime.retirementSignal]);
  const audioArtwork = useMemo(() => audioFence && sameAuthority(snapshot.authority, authority) ? runtime.artwork(snapshot.entry?.posterUrl) : undefined,
    [audioFence, snapshot.authority, authority, runtime, snapshot.entry?.posterUrl]);
  const coverPublication = useMemo(() => audioFence ? {fence: audioFence, source: audioArtwork,
    controller: morph, scope: coverScope, opening: coverOpeningKey, pageOpen: listeningOpen, current: coverCurrent, subscribe: coverSubscribe} : undefined,
    [audioFence, audioArtwork, morph, coverScope, coverOpeningKey, listeningOpen, coverCurrent, coverSubscribe]);
  useListeningCoverPublication(coverPublication);
  usePlayerMorphPublication(morph, sameAuthority(snapshot.authority, authority) && !theme.isTV ? audioFence ?? pictureFence : undefined);
  const {dockX, dockFade, dockTravelFade} = morph;
  useEffect(() => {alive.current = true; return () => {alive.current = false;};}, []);
  useEffect(() => {
    const original = runtime.retirementSignal;
    if (original?.aborted) return;
    const releaseBack = registerBack(() => {
      if (original?.aborted) return false;
      const current = adapter.getSnapshot();
      const shell = runtime.getSnapshot();
      if (shell.selectionActive || shell.homeObscured) return false;
      const startingFull = typeof tvStartingFullScreen === 'function'
        ? tvStartingFullScreen(current, theme.isTV)
        : theme.isTV && !current.retired && !!current.starting && !current.dock.local && !current.startFailure && !current.capacityWait;
      if (startingFull && sameAuthority(current.authority, authority) && current.starting) {
        current.starting.stop();
        return true;
      }
      const transition = nativeShellBackTransition(adapter.dock, current, authority, theme.isTV);
      if (!transition) return false;
      void adapter.onTransition(transition).catch(runtime.reportError);
      return true;
    }, {scope: 'surface'});
    const off = () => releaseBack();
    original?.addEventListener('abort', off, {once: true});
    if (original?.aborted) off();
    return () => {original?.removeEventListener('abort', off);off();};
  }, [adapter, authority, runtime, theme.isTV]);
  const onSlot = useCallback((bounds: NativeShellBounds) => {
    if (runtime.retirementSignal?.aborted) return;
    slot.current = bounds;
    const node = host.current, source = adapter.getSnapshot().fence, revision = ++slotRevision.current, layoutVersion = hostLayoutNow.current;
    if (!node || !source || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) return;
    // The art slot is measured in window coordinates. Fabric's viewport origin
    // can include edge-to-edge insets; the persistent overlay uses local bounds.
    node.measureInWindow((x, y) => {
      if (runtime.retirementSignal?.aborted) return;
      const current = adapter.getSnapshot();
      if (!alive.current || dockX.value !== 0 || dockFade.value !== 1 || host.current !== node || hostLayoutNow.current !== layoutVersion || revision !== slotRevision.current || !sameAuthority(current.authority, authority)
        || !sameFence(current.fence, source) || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const next = {...bounds, x: bounds.x - x, y: bounds.y - y};
      if (navigation && navigation.getSnapshot() !== navigationState) return;
      const measuredWindow = currentWindow.current;
      setDockMeasurement(previous => previous && sameFence(previous.fence, source)
        && previous.window.width === measuredWindow.width && previous.window.height === measuredWindow.height
        && Object.keys(next).every(key => previous.bounds[key as keyof NativeShellBounds] === next[key as keyof NativeShellBounds])
        ? previous : {fence: source, window: measuredWindow, bounds: next});
    });
  }, [adapter, authority, dockX, dockFade, navigation, navigationState, runtime.retirementSignal]);
  const measureExpandedSlot = useCallback(() => {
    const source = watch?.getSnapshot(), current = adapter.getSnapshot(), node = host.current, revision = ++watchRevision.current;
    if (docked || !current.dock.local?.expanded || !watch || !node || !sameAuthority(current.authority, authority) || !watchSlotIsCurrent(source, authority, current.fence, currentWindow.current)) return;
    node.measureInWindow((x, y) => {
      const now = adapter.getSnapshot();
      if (!alive.current || !now.dock.local?.expanded || currentWatch.current !== watch || runtime.watch !== watch || host.current !== node || revision !== watchRevision.current
        || watch.getSnapshot() !== source || !sameAuthority(now.authority, authority) || !watchSlotIsCurrent(source, authority, now.fence, currentWindow.current)) return;
      const bounds = watchSlotInHost(source, {x, y});
      if (!bounds) return;
      setExpandedMeasurement(previous => previous?.reader === watch && previous.slot === source && previous.host === node
        && Object.keys(bounds).every(key => previous.bounds[key as keyof NativeShellBounds] === bounds[key as keyof NativeShellBounds]) ? previous : {reader: watch, slot: source, host: node, bounds});
    });
  }, [adapter, authority, docked, runtime, watch]);
  useEffect(() => {measureExpandedSlot();}, [measureExpandedSlot, watchSlot, window, snapshot.fence]);
  const horizontalVideo = docked && (local?.kind === 'video' || local?.kind === 'live');
  const dockMotion = useAnimatedStyle(() => ({opacity: horizontalVideo ? Math.min(dockFade.value, dockTravelFade?.value ?? 1) : 1, transform: [{translateX: horizontalVideo ? dockX.value : 0}]}));
  const equalizer = useSyncExternalStore(nativeEqualizer.subscribe, nativeEqualizer.getSnapshot);
  // The line is the committed plan plus the engine's own facts, or nothing.
  const signal = useMemo(() => {const input = nativeMusicSignal(snapshot, equalizer.value); return input ? musicSignalView(input) : undefined;}, [snapshot, equalizer.value]);
  // The song's own lyrics need the session-bound target the server validates: the queue
  // fence's session and source, and the entry's library. Keys, not objects, so a position
  // update cannot rebuild the reader; the reader itself is owned by the lyric panel.
  const lyricsKeys = nativeLyricsTargetKey(snapshot);
  const lyricsTarget = useMemo<LyricsTarget | undefined>(() => {
    if (!lyricsKeys) return undefined;
    const [sessionId, sessionGeneration, itemId, sourceId, libraryId] = JSON.parse(lyricsKeys) as [string, number, string, string, string];
    return {itemId, libraryId, sessionId, sessionGeneration, ...(sourceId ? {sourceId} : {})};
  }, [lyricsKeys]);
  const lyricsOffered = !!lyricsTarget && !!runtime.lyrics && runtime.lyricsEnabled?.() === true;
  // The remote's Play/Pause pauses and resumes music or an audiobook from any screen, on
  // every TV whose system does not already do it. The read happens at the press, from the dock itself.
  const listeningPresentation = useRef<DockHostProps['presentation']>({});
  const ownsPlayPause = useTVPlayPauseOwner('shell', () => theme.isTV && tvPlayPauseTogglesListening());
  useTVKeyEvent(event => {
    if (event.key !== 'playPause' || event.phase !== 'press' || !ownsPlayPause()) return;
    if (!sameAuthority(adapter.getSnapshot().authority, authority)) return;
    const command = listeningPlayPauseCommand(currentOccupant(adapter.dock, adapter.dock.getSnapshot(), listeningPresentation.current));
    if (command && commandIsCurrent(adapter.dock, command)) void action(command).catch(runtime.reportError);
  });
  if (!sameAuthority(snapshot.authority, authority)) return null;
  const initial = !theme.isTV && initialGeometry.current?.key === snapshot.initialPresentation?.key && !snapshot.retired && snapshot.playback.phase !== 'error'
    && snapshot.initialPresentation && fence && sameFence(snapshot.initialPresentation.fence, fence) ? snapshot.initialPresentation : undefined;
  const initialFull = initial && initialGeometry.current?.key === initial.key ? initialGeometry.current.frame : undefined;
  const initialFrame = initial && snapshot.firstVideoFrame && snapshot.firstVideoFrame.sessionId === initial.fence.sessionId
    && snapshot.firstVideoFrame.generation === initial.fence.generation;
  const Surface = adapter.Surface;
  const presentation: DockPresentation | undefined = fence && snapshot.subject ? {fence, identity: liveWaitingIdentity(playbackIdentity(snapshot.subject, 'dock', runtime.text), snapshot.playback, () => runtime.text.t('next.dock.channelSourceWaiting')),
    artwork: audioArtwork ?? runtime.artwork(snapshot.entry?.posterUrl), ambient: runtime.ambient(realArtworkUrl(snapshot.entry, 'poster')), durationSeconds: snapshot.playback.duration > 0 ? snapshot.playback.duration : undefined,
    seekWindow: snapshot.seekWindow ? {start: snapshot.seekWindow.startSeconds, end: snapshot.seekWindow.endSeconds} : undefined,
    finished: snapshot.playback.phase === 'ended', skipBackSeconds: runtime.skipBackSeconds, skipForwardSeconds: runtime.skipForwardSeconds, capabilities: snapshot.capabilities} : undefined;
  const cast=playOnState?.cast,castSource=cast?.source;
  const castIdentity=castSource?.snapshot.subject?playbackIdentity(castSource.snapshot.subject,'dock',runtime.text):undefined;
  const observed=cast?.receiver,casting=cast?.cast.phase==='casting',known=!!observed&&observed.itemId===cast?.cast.itemId;
  const remotePresentation:DockPresentation|undefined=cast&&castSource&&castIdentity&&snapshot.dock.remote?.kind==='cast'&&snapshot.dock.remote.id===castSource.id?{
    fence:castSource.fence,identity:{...castIdentity,id:observed?.itemId||cast.cast.itemId||castIdentity.id,title:cast.title??runtime.text.t('player.queueNowPlaying'),subtitle:[]},
    artwork:runtime.artwork(cast.posterUrl),ambient:runtime.ambient(cast.posterUrl),device:cast.cast.deviceName??runtime.text.t('cast.theTV'),
    positionKnown:!!observed,durationSeconds:observed&&observed.durationSeconds>0?observed.durationSeconds:undefined,
    skipBackSeconds:runtime.skipBackSeconds,skipForwardSeconds:runtime.skipForwardSeconds,
    capabilities:{play:casting&&known&&observed.paused,pause:casting&&known&&!observed.paused,stop:cast.cast.phase!=='off'||cast.cast.transferPending===true,
      seek:casting&&known&&observed.durationSeconds>0,previous:false,next:false,cast:false}}:undefined;
  listeningPresentation.current = {local: presentation, remote: remotePresentation};
  // A validated returning receiver is a view-only occupant. No local fence,
  // queue, runtime session or source is fabricated to keep this bar mounted.
  const viewFence=cast?.control,returningView=cast?.resumed,viewKind=cast?.displayKind,viewTitle=cast?.title;
  const castView:CastDockBinding|undefined=playOn&&cast&&returningView&&viewFence&&viewKind&&viewTitle&&
    (casting||cast.cast.remoteStopped)&&playOn.cast.viewIsCurrent(viewFence)?(()=>{
      const playback={kind:'cast' as const,fence:viewFence,positionSeconds:known?observed!.positionSeconds:0,playing:casting&&known&&!observed!.paused,expanded:false as const};
      return {isCurrent:playOn.cast.viewIsCurrent,occupant:{mode:'cast' as const,playback,
        remote:{id:returningView.id,kind:'cast' as const,phase:cast.cast.remoteStopped?'stopped' as const:'playing' as const,sequence:JSON.stringify(viewFence.remote),positionSeconds:playback.positionSeconds,playback},
        presentation:{fence:viewFence,identity:{id:viewFence.remote.occurrence.itemId,kind:viewKind,title:viewTitle,subtitle:[]},
          artwork:runtime.artwork(cast.posterUrl),ambient:runtime.ambient(cast.posterUrl),device:cast.cast.deviceName,
          positionKnown:known,durationSeconds:known&&observed!.durationSeconds>0?observed!.durationSeconds:undefined,
          skipBackSeconds:runtime.skipBackSeconds,skipForwardSeconds:runtime.skipForwardSeconds,
          capabilities:{play:casting&&known&&!cast.cast.controlPending&&observed!.paused,pause:casting&&known&&!cast.cast.controlPending&&!observed!.paused,
            stop:casting&&!cast.cast.controlPending,seek:casting&&known&&!cast.cast.controlPending&&observed!.durationSeconds>0,previous:false,next:false,cast:false}}}};
    })():undefined;
  // tablet-play9/10: a music or audiobook occupant that the viewer expanded is the
  // listening surface, drawn from the same dock occupant and the listening owner's
  // queue. The dock stays underneath; this never starts a second session.
  const dockedLocal = snapshot.dock.local;
  const liveDock = adapter.dock.getSnapshot();
  const dockSnapshot = typeof sameDockStateStructure === 'function' && sameDockStateStructure(liveDock, snapshot.dock) ? liveDock : snapshot.dock;
  const tvStarting = (typeof tvStartingFullScreen === 'function'
    ? tvStartingFullScreen(snapshot, theme.isTV)
    : theme.isTV && !snapshot.retired && !!snapshot.starting && !snapshot.dock.local && !snapshot.startFailure && !snapshot.capacityWait)
    && sameAuthority(snapshot.authority, authority);
  const listeningPaint = !theme.isTV ? localListeningOccupant(adapter.dock, dockSnapshot, presentation) : null;
  const nowPlaying = expandedListeningOccupant(adapter.dock, dockSnapshot, presentation);
  const previewListening = !nowPlaying ? listeningPaint : null;
  const listeningView: NowPlayingScreenProps | undefined = nowPlaying && (nowPlaying.mode === 'music' || nowPlaying.mode === 'audiobook') ? {
    occupant: nowPlaying, progressSource, queue: snapshot.queue?.view ?? undefined, artwork: runtime.artwork,
    width, height, topInset: insets.top, bottomInset: insets.bottom, backgroundHosted: !theme.isTV,
    onAction: command => {void action(command).catch(runtime.reportError);},
    onQueuePlay: adapter.queuePlay ? (queueId, entryId, revision) => {
      void adapter.queuePlay!(queueId, entryId, revision).catch(error => {
        const code = error && typeof error === 'object' ? (error as {code?: unknown}).code : undefined;
        if (code === 'listening_stale' || code === 'cancelled' || code === 'stale') return;
        runtime.reportError(error);
      });
    } : undefined,
    ...(listeningPorts ?? {}),
    onAddToPlaylist: theme.isTV && runtime.listeningPlaylist?.canOpen(nowPlaying.playback.fence) ? () => runtime.listeningPlaylist?.open(nowPlaying.playback.fence) : undefined,
    queuePolicy: runtime.listeningQueuePolicy, signal,
    song: {token: listeningSong.song, pending: listeningSong.pending, favorite: listeningSong.favorite},
    sleepAtMs: snapshot.playback.listeningDeadlines?.sleepAtMs ?? null,
    sleepEnd: adapter.sleepEnd?.(nowPlaying.playback.fence),
    notice: snapshot.playback.listeningNotice ? listeningNoticeKey(snapshot.playback.listeningNotice) : undefined, reportError: runtime.reportError,
    lyrics: lyricsOffered && lyricsTarget && runtime.lyrics ? <NowPlayingLyrics read={runtime.lyrics} target={lyricsTarget}
      positionSeconds={playbackPosition(nowPlaying)} progressSource={progressSource} playing={nowPlaying.playback.playing}
      onSeek={seconds => {const current = adapter.getSnapshot(); if (current.fence && sameFence(current.fence, nowPlaying.playback.fence)) void adapter.seek(current.fence, seconds).catch(runtime.reportError);}}/> : undefined,
    onClose: () => {
      const current = adapter.getSnapshot();
      if (!current.dock.local?.expanded || !current.fence || !sameFence(current.fence, nowPlaying.playback.fence)) return;
      // Apple TV can restore the mini card itself. That return focus should not reopen the player.
      if (theme.isTV) returnedListening.current = current.fence;
      void adapter.onTransition(adapter.dock.collapse(current.fence)).catch(runtime.reportError);
    },
  } : undefined;
  return <View ref={host} collapsable={false} onLayout={event => {
    hostLayoutNow.current++;
    const layout = event?.nativeEvent?.layout;
    if (layout && Number.isFinite(layout.width) && Number.isFinite(layout.height) && layout.width > 0 && layout.height > 0) {
      setHostSize(previous => previous && previous.width === layout.width && previous.height === layout.height ? previous : {width: layout.width, height: layout.height});
    }
    if (slot.current) onSlot(slot.current);
    measureExpandedSlot();
  }} pointerEvents="box-none" testID="native-persistent-playback" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: theme.layers.player}}>
    <Animated.View pointerEvents="box-none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, dockMotion]}>
      {theme.isTV && isVideo && !docked && <View testID="native-tv-player-backdrop" pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: '#000'}}/>}
      <PlayerMorph controller={morph} fence={pictureFence} docked={docked} away={snapshot.pictureInPicture?.active === true && snapshot.pictureInPicture.state !== 'restore'} fullFrame={fullFrame} dockFrame={effectiveDockFrame}>
        {context => <Surface dockBounds={pictureFence && (dockSlot || collapsingVideo) ? context.bounds : undefined} expandedBounds={pictureFence && expandedReady ? context.bounds : undefined} docked={context.docked || (!expandedReady && !!dockSlot)} subtitlesVisible={context.subtitlesVisible} subtitleBottomInset={!context.docked && expandedReady ? subtitleBottomInset : 0} subtitleTopInset={!context.docked && expandedReady ? subtitleTopInset : 0} surfaceActive={!!pictureFence && context.surfaceActive}/>}
      </PlayerMorph>
      {pictureFence && local?.expanded && !theme.isTV && expandedReady && <GestureDetector gesture={morph.gesture}>
        <View accessible={false} style={watch ? {position: 'absolute', left: fullFrame.x, top: fullFrame.y, width: fullFrame.width, height: fullFrame.height} : {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}/>
      </GestureDetector>}
      <View pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
        {(!theme.isTV || (!nowPlaying && !dockedLocal?.expanded && !tvStarting)) && <DockHost testID={theme.isTV && fence ? focusTestID(tvFocusIds(authority).surface('playback'), JSON.stringify(fence)) : undefined} dock={adapter.dock} snapshot={dockSnapshot} progressSource={progressSource} presentation={{local: presentation,remote:remotePresentation}} castView={castView} morph={morph} onVideoSlot={onSlot} contentInset={contentInset}
          visible={snapshot.pictureInPicture?.active !== true && !dockSuppressed}
          tvExpanded={!!dockedLocal?.expanded} tvRailExpanded={tvRailExpanded} returningFromPlayer={!!fence && !!returnedListening.current && sameFence(fence, returnedListening.current)}
          onTVExpandedChange={open => {
            if (!fence) return;
            if (open) returnedListening.current = undefined;
            void action({type: open ? 'expand' : 'collapse', fence}).catch(runtime.reportError);
          }}
          onAction={command => {void action(command).catch(runtime.reportError);}}/>}
        {/* An accepted Play is drawn at once; full-screen on TV, bottom dock on touch. */}
        {!dockSuppressed && snapshot.starting && !snapshot.dock.local && !snapshot.retired && sameAuthority(snapshot.authority, authority) && (!theme.isTV || (!snapshot.startFailure && !snapshot.capacityWait)) && <StartingDock key={snapshot.starting.key}
          title={snapshot.starting.display.title} subtitle={snapshot.starting.display.subtitle} icon={snapshot.starting.display.icon}
          reason={snapshot.starting.reason === 'channel_source' ? runtime.text.t('next.dock.channelSourceWaiting') : undefined}
          artwork={snapshot.starting.display.localArtwork ? {uri: snapshot.starting.display.localArtwork, cacheKey: snapshot.starting.display.localArtwork} : snapshot.starting.display.posterUrl ? runtime.artwork(snapshot.starting.display.posterUrl) : undefined}
          onStop={snapshot.starting.stop} frame={dockBarFrame(theme.isTV ? 'tv' : theme.platform, undefined, insets.bottom, contentInset)}/>}
        {!dockSuppressed && !nowPlaying && dockedLocal?.expanded !== true && snapshot.playback.listeningNotice && <NativeListeningNotice key={snapshot.playback.listeningNotice}
          notice={listeningNoticeKey(snapshot.playback.listeningNotice)} bottomOffset={insets.bottom + (theme.platform === 'web' ? 100 : theme.platform === 'tablet' ? 66 : 62) + 10}/>}
        {previewListening && <ListeningPagePreview occupant={previewListening} queue={snapshot.queue?.view ?? undefined} sidePane={!!(snapshot.queue?.view || lyricsOffered)} width={width} height={height} topInset={insets.top} bottomInset={insets.bottom}/>}
        {theme.isTV ? <TVListeningRoute value={listeningView} scope={authorityKey(authority)} onPresenceChange={onTVListeningPresenceChange}/> : listeningView && <AudioPlayerPage {...listeningView}/>}
        {theme.isTV && nowPlaying && runtime.listeningPlaylist?.render(runtime)}
      </View>
    </Animated.View>
    {listeningPaint && <ListeningPageBackground fallbackVisible={false} fence={listeningPaint.playback.fence} ambient={listeningPaint.presentation.ambient} height={height}/>}
    {initial && initialFull && <InitialPicturePresentation key={initialPictureKey(initial.key)} offer={initial} host={host} full={initialFull}
      dock={dockSlot} docked={docked} firstFrame={!!initialFrame} controller={morph} travel={morphTravel}/>}
    {!theme.isTV && !snapshot.retired && sameAuthority(snapshot.authority, authority) && !snapshot.startFailure && !snapshot.capacityWait
      && snapshot.playback.preparation && <TouchPlaybackPreparation message={runtime.text.t(snapshot.playback.preparation.messageId)}/>}
    {preparation && <TVPlaybackPreparation message={runtime.text.t(preparation.messageId)}/>}
    {snapshot.startTimedOut && !snapshot.retired && sameAuthority(snapshot.authority, authority) && <StartTimedOut key={snapshot.startTimedOut.key} timedOut={snapshot.startTimedOut} runtime={runtime}/>}
    {(snapshot.startFailure || snapshot.capacityWait) && (theme.isTV
      ? <TVStartFailure failure={snapshot.startFailure} wait={snapshot.capacityWait} runtime={runtime}/>
      : <TouchStartFailure failure={snapshot.startFailure} wait={snapshot.capacityWait} runtime={runtime}/>)}
    {/* One Play on sheet for every surface: the dock, a title page's control and the touch
        listening output all open the same shell controller, so it is mounted once here. */}
    {runtime.playOn && <NativePlayOnSheets controller={runtime.playOn} artwork={runtime.artwork} ambient={runtime.ambient}
      airPlayVideo={snapshot.capabilities.airPlayVideo === true} skipBackSeconds={runtime.skipBackSeconds} skipForwardSeconds={runtime.skipForwardSeconds ?? 30}
      onLinkTV={() => {
        // A retained sheet may only leave for another page while the same shell and playback
        // context still own it; a retired viewer never navigates from a stale sheet.
        const live = adapter.getSnapshot();
        if (!runtime.openServers || !sameAuthority(live.authority, authority)) return;
        runtime.openServers('consent-kind'); runtime.playOn?.close();
      }}/>}
  </View>;
}

/** The current song's lyric target, as a stable key string: the queue fence's session
 * and source plus the entry's library. Empty when no song is playing on a queue. */
function nativeLyricsTargetKey(snapshot: NativeShellPlaybackSnapshot): string {
  const dock = snapshot.dock.local, fence = snapshot.fence, entry = snapshot.entry;
  if (!dock || dock.expanded !== true || dock.kind !== 'music' || !fence || fence.kind !== 'queue' || !sameFence(dock.fence, fence) || !entry?.libraryId) return '';
  return JSON.stringify([fence.sessionId, fence.generation, fence.itemId, fence.sourceId ?? '', entry.libraryId]);
}
