import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {registerBack} from '../../../kit/navigation/back';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {presentError} from '../../../../../../packages/client-core/src/presentation/errors';
import {videoTrackName, videoTrackWords} from '../../../../../../packages/client-core/src/video-track-labels';
import type {AudioStream, SubtitleStream} from '../../../../../../packages/client-core/src/playback-v1/types';
import type {DownloadBundleChapter} from '../../../../../../packages/client-core/src/downloads';
import type {OfflineEntry, OfflineSnapshot} from '../../../platform/offline-downloads';
import type {RememberedDownloadsOpening} from '../../../shell/remembered-downloads-opening';
import type {createRememberedReadingOwner} from '../../../shell/remembered-reading-owner';
import {downloadEntryIdentity} from '../../../screens/downloads/presentation';
import {createDownloadInventory} from '../../../screens/downloads/inventory';

const empty: Pick<OfflineSnapshot, 'entries'> = Object.freeze({entries: Object.freeze([])});
const emptyChapters: readonly DownloadBundleChapter[] = Object.freeze([]);
const noSub = () => () => {};
const VIDEO_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
const AUDIOBOOK_SPEEDS = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

/** Formats seconds as MM:SS (under an hour) or H:MM:SS (an hour or more). */
export function formatOfflineTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

type Opening = {source: RememberedDownloadsOpening; active: boolean; abort: AbortController; flight?: object};
export type RememberedRun = (action: (lifetime: Readonly<{signal: AbortSignal; isCurrent: () => boolean}>) => Promise<void>) => void;

/** The downloads a phone still plays while it can't reach its server (states 4a's "Your downloads still play"). No normal
 * shell/runtime impersonation: this view borrows only the root's exact offline opening and its one native receipt-owned
 * surface. */
export function useRememberedDownloads({source, onBack}: {source: RememberedDownloadsOpening; onBack: () => void}) {
  const owner = useRef<Opening | undefined>(undefined);
  const [committed, setCommitted] = useState<Opening>(), [busy, setBusy] = useState(false), [failure, setFailure] = useState<unknown>();
  const [reading, setReading] = useState<ReturnType<typeof createRememberedReadingOwner> | undefined>();
  const [activeEntry, setActiveEntry] = useState<OfflineEntry | undefined>();
  const [fullscreen, setFullscreen] = useState(false);
  if (owner.current && owner.current.source !== source) {owner.current.active = false; owner.current.abort.abort();}
  useLayoutEffect(() => {
    const opening: Opening = {source, active: true, abort: new AbortController()}; owner.current = opening; setCommitted(opening);
    setActiveEntry(undefined); setFullscreen(false);
    return () => {opening.active = false; opening.abort.abort(); if (owner.current === opening) owner.current = undefined;};
  }, [source]);
  const subscribe = useCallback((listener: () => void) => {try {return source.current() ? source.device.subscribe(listener) : () => {};} catch {return () => {};}}, [source]);
  const read = useCallback((): Pick<OfflineSnapshot, 'entries'> => {try {return source.current() ? source.device.getSnapshot() : empty;} catch {return empty;}}, [source]);
  const inventory = useMemo(() => {
    const admitted = (entry: OfflineEntry) => {try {const kind = entry.kind ?? entry.info?.kind ?? '';
      return entry.state === 'ready' && ((!!source.player && ['movie', 'episode', 'song', 'audiobook_file'].includes(kind))
        || (['ebook', 'comic'].includes(kind) && !!source.canRead?.(entry))) && source.device.playabilityReason(entry) === null;
    } catch {return false;}};
    return createDownloadInventory({subscribe, getSnapshot: read}, {identity: downloadEntryIdentity,
      membershipKey: entry => [entry.state, entry.kind, entry.info?.kind, admitted(entry)], entryFence: admitted,
      project: entries => entries.filter(admitted).map(downloadEntryIdentity)});
  }, [source, subscribe, read]);
  const entries = useSyncExternalStore(inventory.subscribe, inventory.getMembership, inventory.getMembership);
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const playableMedia = useMemo(() => snapshot.entries.filter(entry => {
    try {
      const kind = entry.kind ?? entry.info?.kind ?? '';
      return entry.state === 'ready' && !!source.player && ['movie', 'episode', 'song', 'audiobook_file'].includes(kind) && source.device.playabilityReason(entry) === null;
    } catch { return false; }
  }), [snapshot.entries, source]);
  const rendered = committed;
  const current = () => !!rendered?.active && rendered.source === source && owner.current === rendered && !rendered.abort.signal.aborted && source.current();
  const run: RememberedRun = action => {
    if (!current() || !rendered || rendered.flight) return;
    const flight = {}; rendered.flight = flight; setBusy(true); setFailure(undefined);
    const active = () => current() && rendered.flight === flight;
    if (!active()) return;
    void action({signal: rendered.abort.signal, isCurrent: active}).catch(error => {if (active()) setFailure(error);})
      .finally(() => {if (active()) {rendered.flight = undefined; setBusy(false);}});
  };
  const play = (entry: OfflineEntry) => {
    const kind = entry.kind ?? entry.info?.kind ?? '';
    if (['ebook', 'comic'].includes(kind)) {
      if (!current() || !source.reading) return;
      try {setFailure(undefined); setFullscreen(false); setReading(source.reading(entry));}
      catch (error) {if (current()) setFailure(error);}
      return;
    }
    const player = source.player;
    if (player) {
      setActiveEntry(entry);
      if (kind === 'song' || kind === 'audiobook_file') setFullscreen(false);
      run(lifetime => player.open(entry, lifetime));
    }
  };
  const activeIndex = activeEntry ? playableMedia.findIndex(e => downloadEntryIdentity(e) === downloadEntryIdentity(activeEntry)) : -1;
  const previousEntry = activeIndex > 0 ? playableMedia[activeIndex - 1] : undefined;
  const nextEntry = activeIndex >= 0 && activeIndex + 1 < playableMedia.length ? playableMedia[activeIndex + 1] : undefined;
  const playPrevious = previousEntry ? () => play(previousEntry) : undefined;
  const playNext = nextEntry ? () => play(nextEntry) : undefined;
  const back = () => {
    if (!current() || !rendered) return;
    if (fullscreen) { setFullscreen(false); return; }
    rendered.active = false; rendered.abort.abort();
    const fence = source.player?.fence(); if (fence) source.player?.close(fence); onBack();
  };
  // Android Back exits fullscreen first, then leaves the list for the recovery page.
  const backRef = useRef(back); backRef.current = back;
  useEffect(() => registerBack(() => {backRef.current(); return true;}, {scope: 'surface'}), []);
  return {
    inventory, entries, busy, current, run, play, back, reading, closeReading: () => {if (current()) setReading(undefined);},
    activeEntry, fullscreen, setFullscreen, playPrevious, playNext,
    failure: failure ? presentError(failure, 'home').body : undefined,
  };
}

type Player = NonNullable<RememberedDownloadsOpening['player']>;
const playing = ['starting', 'ready'];

/** The receipt-only player above the list: its surface, Play/Pause, formatted timestamps, seek scrubber,
 * ±10s skip, playback speed, fullscreen toggle, chapter selection, next/previous switching, and audio/subtitle controls. */
export function useRememberedPlayer({
  player, busy, current, run, source, activeEntry, fullscreen = false, onToggleFullscreen, onPrevious, onNext,
}: {
  player: Player; busy: boolean; current: () => boolean; run: RememberedRun;
  source?: RememberedDownloadsOpening; activeEntry?: OfflineEntry;
  fullscreen?: boolean; onToggleFullscreen?: () => void;
  onPrevious?: () => void; onNext?: () => void;
}) {
  const t = defaultI18n.t;
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot, player.getSnapshot), fence = player.fence();
  const subscribeMeta = source?.subscribePlayerMeta ?? noSub;
  const chapters = useSyncExternalStore(subscribeMeta, () => source?.activeChapters?.() ?? emptyChapters, () => emptyChapters);
  const videoRate = useSyncExternalStore(subscribeMeta, () => source?.videoRate?.() ?? 1, () => 1);
  const [audiobookRate, setAudiobookRate] = useState(1);
  const tracks = state.localTracks, words = videoTrackWords(t, defaultI18n.locale);
  const kind = activeEntry?.kind ?? activeEntry?.info?.kind ?? '';
  const isAudio = kind === 'song' || kind === 'audiobook_file';
  const isAudiobook = kind === 'audiobook_file';
  const isSong = kind === 'song';
  const durationSeconds = Math.max(0, state.session?.duration ?? 0);
  const positionSeconds = Math.max(0, Math.min(durationSeconds > 0 ? durationSeconds : Infinity, state.positionSeconds));
  const positionLabel = formatOfflineTimestamp(positionSeconds);
  const durationLabel = formatOfflineTimestamp(durationSeconds);
  const name = (track: AudioStream | SubtitleStream, index: number) => {
    const value = videoTrackName(track, words);
    return {label: value.first || t('next.kit.track', {number: index + 1}), description: value.rest || undefined};
  };
  const seconds = (value: number) => new Intl.NumberFormat(defaultI18n.locale, {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(value);
  const changing = busy || !playing.includes(state.phase);
  const canSeek = !!fence && !busy && ['starting', 'ready', 'ended'].includes(state.phase) && durationSeconds > 0;
  const seekTo = (target: number) => {
    if (!fence || !current() || durationSeconds <= 0) return;
    const clamped = Math.max(0, Math.min(durationSeconds, target));
    player.seek(fence, clamped);
  };
  const timing = fence && tracks?.subtitleTrackId && tracks.subtitleTimingSupported ? {
    label: t('player.opt.timing'), value: t('player.opt.offsetSeconds', {seconds: seconds(tracks.subtitleOffsetMs / 1000)}),
    steps: [-500, 500].map(delta => ({id: String(delta), label: `${delta < 0 ? '−' : '+'}${seconds(.5)}`,
      accessibilityLabel: t(delta < 0 ? 'player.opt.earlier' : 'player.opt.later'),
      disabled: changing || Math.abs(tracks.subtitleOffsetMs + delta) > 600_000,
      onPress: () => {if (current()) run(async () => player.change(fence, {subtitleTrackId: tracks.subtitleTrackId, subtitleOffsetMs: tracks.subtitleOffsetMs + delta}));}})),
  } : undefined;
  const currentRate = isAudiobook ? audiobookRate : videoRate;
  const rateOptions = isAudiobook ? AUDIOBOOK_SPEEDS : VIDEO_SPEEDS;
  const speed = fence && !isSong ? {
    label: t('player.opt.speed'),
    value: String(currentRate),
    disabled: changing,
    options: rateOptions.map(rate => ({value: String(rate), label: `${rate}×`})),
    onValueChange: (value: string) => {
      const rate = Number(value);
      if (!current() || !Number.isFinite(rate) || rate <= 0) return;
      if (isAudiobook) {
        setAudiobookRate(rate);
        player.setRate(fence, rate);
      } else {
        source?.setVideoRate?.(rate);
      }
    },
  } : undefined;
  const activeChapter = chapters.reduce<DownloadBundleChapter | undefined>((found, ch) =>
    positionSeconds >= ch.startSeconds ? ch : found, chapters[0]);
  const chapterChoice = fence && chapters.length > 0 ? {
    label: t('player.opt.chapters'),
    value: String(activeChapter?.startSeconds ?? chapters[0]!.startSeconds),
    disabled: !canSeek,
    options: chapters.map((ch, idx) => ({
      value: String(ch.startSeconds),
      label: ch.title || `${t('player.opt.chapters')} ${idx + 1}`,
      description: formatOfflineTimestamp(ch.startSeconds),
    })),
    onValueChange: (value: string) => {
      const start = Number(value);
      if (Number.isFinite(start)) seekTo(start);
    },
  } : undefined;
  return {
    Surface: player.Surface,
    isAudio,
    fullscreen: !isAudio && fullscreen,
    onToggleFullscreen: fence && !isAudio && onToggleFullscreen ? onToggleFullscreen : undefined,
    nowPlaying: fence && activeEntry ? {
      title: activeEntry.title,
      subtitle: activeEntry.subtitle || undefined,
      artworkUrl: activeEntry.artworkUrl || undefined,
    } : undefined,
    toggle: fence ? {
      label: t(state.phase !== 'ended' && state.intent === 'playing' ? 'action.pause' : 'action.play'),
      disabled: busy || !['starting', 'ready', 'ended'].includes(state.phase),
      onPress: () => {
        if (!current()) return;
        if (state.phase === 'ended') run(lifetime => player.replay(fence, lifetime));
        else if (state.intent === 'playing') player.pause(fence);
        else player.resume(fence);
      },
      position: `${positionLabel} / ${durationLabel}`,
    } : undefined,
    scrubber: fence && durationSeconds > 0 ? {
      positionSeconds,
      durationSeconds,
      positionLabel,
      durationLabel,
      disabled: !canSeek,
      onSeek: seekTo,
      onSkipBack: () => seekTo(positionSeconds - 10),
      onSkipForward: () => seekTo(positionSeconds + 10),
    } : undefined,
    navigation: fence && (onPrevious || onNext) ? {
      previous: onPrevious ? {disabled: busy, onPress: onPrevious} : undefined,
      next: onNext ? {disabled: busy, onPress: onNext} : undefined,
    } : undefined,
    speed,
    chapters: chapterChoice,
    audio: fence && tracks && tracks.audio.length > 1 ? {label: t('title.audio'), value: tracks.audioTrackId ?? '', disabled: changing,
      options: tracks.audio.map((track, index) => ({value: track.id, ...name(track, index)})),
      onValueChange: (id: string) => {if (current()) run(async () => player.change(fence, {audioTrackId: id}));}} : undefined,
    subtitles: fence && tracks && tracks.subtitles.length > 0 ? {label: t('player.opt.subtitles'), value: tracks.subtitleTrackId ?? '', disabled: changing,
      options: [{value: '', label: t('player.opt.off')}, ...tracks.subtitles.map((track, index) => ({value: track.id, ...name(track, index), disabled: track.unavailable}))],
      onValueChange: (id: string) => {if (current()) run(async () => player.change(fence, {subtitleTrackId: id || null}));}} : undefined,
    subtitleError: fence && tracks?.subtitleError ? t('player.opt.unavailable') : undefined,
    timing, error: state.error || undefined,
  };
}

/** The account entry's shortcut to the same downloads while recovery is on screen. */
export function useRememberedShortcut(source: RememberedDownloadsOpening) {
  const owner = useRef<{source: RememberedDownloadsOpening; active: boolean} | undefined>(undefined);
  const [opening, setOpening] = useState<{source: RememberedDownloadsOpening; active: boolean}>();
  if (owner.current && owner.current.source !== source) owner.current.active = false;
  useLayoutEffect(() => {const ticket = {source, active: true}; owner.current = ticket; setOpening(ticket);
    return () => {ticket.active = false; if (owner.current === ticket) owner.current = undefined;};}, [source]);
  const snapshot = useSyncExternalStore(source.entry.subscribe, source.entry.getSnapshot, source.entry.getSnapshot);
  return !snapshot.available || !source.current() ? undefined
    : () => {if (opening?.active && opening.source === source && owner.current === opening && source.current()) source.entry.open();};
}
