import type {ComponentType, RefObject} from 'react';
import type {View} from 'react-native';
import type {HomeSelectionPlaybackPort} from '../../../../packages/client-core/src/home-selection/types';
import type {SelectionContext} from '../../../../packages/client-core/src/selection-model/index';
import type {PlaybackSnapshot} from '../../../../packages/client-core/src/index';
import type {V1QueuePlayer, V1QueueEditIntent} from '../../../../packages/client-core/src/playback-v1/v1-queue-player';
import type {SegmentInput} from '../../../../packages/client-core/src/playback-v1/queue';
import type {QueueHeader} from '../../../../packages/client-core/src/playback-v1/types';
import type {QueuePlayerState} from '../../../../packages/client-core/src/queue-controller';
import type {ContentEntry} from '../../../../packages/client-core/src/library-content';
import type {PlaybackSubject} from '../../../../packages/client-core/src/presentation/kit-model';
import type {NativePlaybackAdapter, NativePlaybackRuntimeSnapshot} from '../platform/playback/types';
import {sameFence, type DockState, type DockTransition, type PlaybackDock, type PlaybackFence, type RemoteDock} from '../../../../packages/player-core/src';
import {sameAuthority, type ShellAuthority} from './model';
import type {NativeShellRoute} from './routes';
import type {NativePlaybackStartFailure} from '../platform/playback/start-failure';
import type {NativePlaybackCapacityWait} from '../platform/playback/capacity-retry';
import type {NativeStartArtworkOffer} from '../platform/playback/start-presentation';

export type NativeShellPlaybackStart = Readonly<{
  /** The real display record and the server-selected target stay separate for show continuations. */
  entry: ContentEntry;
  target: NonNullable<ContentEntry['playback']>;
  origin?: Readonly<{kind: 'home-row'; rowId: string}>;
  /** Ordinary Play/Resume asks the server for its current position. */
  startIntent?: 'resume' | 'start-over' | 'explicit';
  /** An exact edition to start, used only when the server still offers it. */
  versionId?: string;
  presentation?: NativeStartArtworkOffer;
}>;
export type NativeShellBounds = Readonly<{x: number; y: number; width: number; height: number}>;
export type NativeShellPlaybackSnapshot = Readonly<{
  /** Actual runtime retirement, never inferred from a missing session/fence. */
  retired: NativePlaybackRuntimeSnapshot['retired'];
  authority: ShellAuthority;
  dock: DockState;
  playback: PlaybackSnapshot;
  startFailure?: NativePlaybackStartFailure;
  capacityWait?: NativePlaybackCapacityWait;
  /** The drawn start and its 5 s watch (platform/playback/runtime.ts). */
  starting?: NativePlaybackRuntimeSnapshot['starting'];
  startTimedOut?: NativePlaybackRuntimeSnapshot['startTimedOut'];
  initialPresentation?: NativePlaybackRuntimeSnapshot['initialPresentation'];
  firstVideoFrame?: NativePlaybackRuntimeSnapshot['firstVideoFrame'];
  fence?: PlaybackFence;
  subject?: PlaybackSubject;
  entry?: ContentEntry;
  /** The listening owner's own queue projection for a queue-backed occupant (album,
   * artist, audiobook): the same items, order and durations the engine plays, read
   * here only to draw them. Absent for a local file or while no queue is ready. */
  queue?: QueuePlayerState;
  /** The playing book's chapters across its parts (MU-2). */
  bookChapters?: NativePlaybackRuntimeSnapshot['bookChapters'];
  /** The runtime's admitted retained-view fact, passed through without inference. */
  pictureInPicture?: NativePlaybackRuntimeSnapshot['pictureInPicture'];
  seekWindow?: Readonly<{startSeconds: number; endSeconds: number}>;
  capabilities: Readonly<{play: boolean; pause: boolean; stop: boolean; retry?: boolean; queueEdit?: boolean; seek: boolean; previous: boolean; next: boolean; cast: boolean; airPlayVideo?: boolean}>;
}>;

/** Wraps a store snapshot reader so useSyncExternalStore preserves the previous object reference
 *  whenever only ignored fields (such as 2-4 Hz playback position ticks) changed. */
export function createStructuralSnapshotReader<T>(getSnapshot: () => T, isEqual: (a: T, b: T) => boolean): () => T {
  let hasPrevious = false;
  let previous: T;
  return () => {
    const next = getSnapshot();
    if (hasPrevious && isEqual(previous, next)) return previous;
    hasPrevious = true;
    previous = next;
    return next;
  };
}

function sameDockStructure(a: DockState | undefined, b: DockState | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const al = a.local, bl = b.local;
  if (!!al !== !!bl) return false;
  if (al && bl && (al.kind !== bl.kind || al.playing !== bl.playing || al.expanded !== bl.expanded
    || al.queue !== bl.queue || !sameFence(al.fence, bl.fence))) return false;
  const ar = a.remote, br = b.remote;
  if (!!ar !== !!br) return false;
  if (ar && br && (ar.id !== br.id || ar.kind !== br.kind || ar.phase !== br.phase || ar.sequence !== br.sequence
    || Math.floor(ar.positionSeconds) !== Math.floor(br.positionSeconds)
    || ar.playback.kind !== br.playback.kind || ar.playback.playing !== br.playback.playing
    || ar.playback.expanded !== br.playback.expanded || !sameFence(ar.playback.fence, br.playback.fence))) return false;
  if (!!a.parkedAudio !== !!b.parkedAudio || (a.parkedAudio && b.parkedAudio && !sameFence(a.parkedAudio.fence, b.parkedAudio.fence))) return false;
  if (!!a.resumeVideo !== !!b.resumeVideo || (a.resumeVideo && b.resumeVideo && !sameFence(a.resumeVideo.fence, b.resumeVideo.fence))) return false;
  return true;
}

function samePlaybackFields(a: PlaybackSnapshot | undefined, b: PlaybackSnapshot | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.phase === b.phase
    && a.intent === b.intent
    && a.itemId === b.itemId
    && a.duration === b.duration
    && a.intentId === b.intentId
    && a.playbackRun === b.playbackRun
    && a.seekRevision === b.seekRevision
    && a.recovering === b.recovering
    && a.linearStalled === b.linearStalled
    && a.preparation === b.preparation
    && a.audioTracks === b.audioTracks
    && a.nativeListening === b.nativeListening
    && a.listeningDeadlines === b.listeningDeadlines
    && a.audioEffects === b.audioEffects
    && a.listeningNotice === b.listeningNotice
    && a.musicFallback === b.musicFallback
    && a.channel === b.channel
    && a.linear === b.linear
    && a.audio === b.audio
    && a.pendingSeek === b.pendingSeek
    && a.seekError === b.seekError
    && a.failedSeek === b.failedSeek
    && a.session === b.session
    && a.error === b.error
    && a.ended === b.ended
    && a.cleanupPending === b.cleanupPending
    && a.cleanupError === b.cleanupError;
}

function sameCapabilities(
  a: NativeShellPlaybackSnapshot['capabilities'] | undefined,
  b: NativeShellPlaybackSnapshot['capabilities'] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.play === b.play && a.pause === b.pause && a.stop === b.stop
    && a.retry === b.retry && a.queueEdit === b.queueEdit && a.seek === b.seek
    && a.previous === b.previous && a.next === b.next && a.cast === b.cast
    && a.airPlayVideo === b.airPlayVideo;
}

/** True when two shell playback snapshots differ only in positionSeconds ticks while the expanded
 *  listening page is not open (so NativePlaybackLayer, DockHost, MediaBar, NowPlayingCard,
 *  PlayerMorph, Surface, and NativePlayOnSheets skip 2-4 Hz re-renders). */
export function sameShellPlaybackStructure(a: NativeShellPlaybackSnapshot, b: NativeShellPlaybackSnapshot): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  // Expanded listening (AudioPlayerPage / TVListeningRoute / synced lyrics) still consumes live position.
  const expandedListening = (a.dock?.local?.expanded === true && (a.dock.local.kind === 'music' || a.dock.local.kind === 'audiobook'))
    || (b.dock?.local?.expanded === true && (b.dock.local.kind === 'music' || b.dock.local.kind === 'audiobook'));
  if (expandedListening && a.playback?.positionSeconds !== b.playback?.positionSeconds) return false;
  if (a.retired !== b.retired) return false;
  if (!sameAuthority(a.authority, b.authority)) return false;
  if (!a.fence ? !!b.fence : !b.fence || !sameFence(a.fence, b.fence)) return false;
  if (!sameDockStructure(a.dock, b.dock)) return false;
  if (!samePlaybackFields(a.playback, b.playback)) return false;
  if (!sameCapabilities(a.capabilities, b.capabilities)) return false;
  if (a.seekWindow?.startSeconds !== b.seekWindow?.startSeconds || a.seekWindow?.endSeconds !== b.seekWindow?.endSeconds) return false;
  return a.startFailure === b.startFailure
    && a.capacityWait === b.capacityWait
    && a.starting === b.starting
    && a.startTimedOut === b.startTimedOut
    && a.initialPresentation === b.initialPresentation
    && a.firstVideoFrame === b.firstVideoFrame
    && a.subject === b.subject
    && a.entry === b.entry
    && a.queue === b.queue
    && a.bookChapters === b.bookChapters
    && a.pictureInPicture === b.pictureInPicture;
}

/** TV video has no collapsed state. Audio folds away; phones retain their video dock. */
export function nativeShellBackTransition(dock: PlaybackDock, snapshot: Pick<NativeShellPlaybackSnapshot, 'authority' | 'fence' | 'dock'>, authority: ShellAuthority, isTV: boolean): DockTransition | undefined {
  if (!sameAuthority(snapshot.authority, authority) || !snapshot.fence || !snapshot.dock.local?.expanded || !sameFence(snapshot.dock.local.fence, snapshot.fence)) return undefined;
  const video = snapshot.dock.local.kind === 'video' || snapshot.dock.local.kind === 'live';
  return isTV && video ? dock.close(snapshot.fence) : dock.collapse(snapshot.fence);
}

/** True while a TV start is showing its full-screen starting surface before a real dock exists. */
export function tvStartingFullScreen(
  snapshot: Pick<NativeShellPlaybackSnapshot, 'retired' | 'starting' | 'dock' | 'startFailure' | 'capacityWait'>,
  isTV: boolean,
): boolean {
  return isTV && !snapshot.retired && !!snapshot.starting && !snapshot.dock.local && !snapshot.startFailure && !snapshot.capacityWait;
}

/** True when playback owns the full screen (expanded local player, or TV full-screen starting surface). */
export function shellMediaExpanded(
  snapshot: Pick<NativeShellPlaybackSnapshot, 'retired' | 'starting' | 'dock' | 'startFailure' | 'capacityWait'>,
  isTV: boolean,
): boolean {
  return snapshot.dock.local?.expanded === true || tvStartingFullScreen(snapshot, isTV);
}

/** Touch routes whose full-screen controls (PIN keypad, reader, live channel, server switch)
 * would be overlapped by the floating mini-player. Playback stays mounted while suppressed. */
export function dockSuppressedForRoute(route: NativeShellRoute | undefined): boolean {
  return route?.kind === 'profiles' || route?.kind === 'servers' || route?.kind === 'read' || route?.kind === 'channel';
}
export type NativeShellSurfaceProps = Readonly<{
  /** Window coordinates measured from the actual art slot; undefined until mounted/measured. */
  dockBounds?: NativeShellBounds;
  /** Absent while the genuine watch outlet has no current measured picture. */
  expandedBounds?: NativeShellBounds;
  docked: boolean;
  subtitlesVisible: boolean;
  /** Optional bottom clearance (window dp) for app-drawn captions above visible TV transport HUD. */
  subtitleBottomInset?: number;
  /** Optional top clearance (window dp) for top-anchored captions below visible handheld top HUD. */
  subtitleTopInset?: number;
  /** Producer composition visibility; false when idle or audio-only. */
  surfaceActive: boolean;
}>;

/** Shell contract for the genuine platform runtime. No engine/session state is synthesized here.
 * Mount Surface exactly once above destinations. The dock positions that same surface; it never
 * receives a second video view or clones/reparents a mounted native player. */
export interface NativeShellPlaybackAdapter {
  dock: PlaybackDock;
  subscribe: (listener: () => void) => () => void;
  subscribeTime?: (listener: () => void) => () => void;
  getPositionSeconds?: () => number;
  getSnapshot: () => NativeShellPlaybackSnapshot;
  start: (input: NativeShellPlaybackStart) => Promise<void>;
  /** The same authority-local queue owner, for screens that play a server-named group
   * (an album or an artist) rather than one item. Absent only where the platform has no queue player. */
  cataloguePlayback?: () => Pick<V1QueuePlayer, 'playSegments'> & Readonly<{
    /** Append to the single authority-local queue, never a second store. */
    enqueueSegments: (segments: readonly SegmentInput[], placement: 'next' | 'end',
      lifetime: Readonly<{signal: AbortSignal; isCurrent: () => boolean}>) => Promise<QueueHeader>;
  }>;
  selectionPlayback: (isCurrent: (context: SelectionContext) => boolean) => HomeSelectionPlaybackPort;
  onTransition: (transition: DockTransition) => Promise<void>;
  restoreBookmark: (expectedBookmarkFence: PlaybackFence, playExplicitly: boolean) => Promise<PlaybackFence | undefined>;
  Surface: ComponentType<NativeShellSurfaceProps>;
  toggle: (fence: PlaybackFence) => Promise<void>;
  replay: (fence: PlaybackFence) => Promise<void>;
  /** Retry the exact failed queue output at its saved target; the core fences the output it replaced. */
  retry?: (fence: PlaybackFence, lifetime: Readonly<{signal: AbortSignal; isCurrent: () => boolean}>) => Promise<void>;
  /** Edit only loaded upcoming rows under the drawn output and revision. */
  editQueue?: (fence: PlaybackFence, request: Readonly<{queueId: string; expectedRevision: string; intent: V1QueueEditIntent}>,
    lifetime: Readonly<{signal: AbortSignal; isCurrent: () => boolean}>) => Promise<void>;
  seek: (fence: PlaybackFence, seconds: number) => Promise<void>;
  /** A row of the book's chapter list (MU-2). */
  playBookChapter?: NativePlaybackAdapter['playBookChapter'];
  skip: (fence: PlaybackFence, seconds: number) => Promise<void>;
  previous: (fence: PlaybackFence) => Promise<void>;
  next: (fence: PlaybackFence) => Promise<void>;
  /** Play one queue entry by identity. The existing queue owner performs it; the
   * revision is the one the drawn row was read from, so a changed queue refuses. */
  queuePlay?: (queueId: string, entryId: string, expectedRevision: string) => Promise<void>;
  /** Channels only: return to the live edge of the retained window. */
  goLive?: (fence: PlaybackFence) => Promise<void>;
  /** Original-source audiobook facts from the existing platform runtime. */
  listeningRead?: NativePlaybackAdapter['listeningRead'];
  /** Session-scoped rate choice, fenced by the platform runtime. */
  setRate: NativePlaybackAdapter['setRate'];
  /** Sleep timer for this playback: minutes, an end of title/chapter/book, or null to clear. */
  setSleepTimer?: (fence: PlaybackFence, choice: import('../platform/playback/types').NativeSleepChoice) => Promise<void>;
  /** The armed end-of timer for this playback, when that is the timer set (MU-6). */
  sleepEnd?: (fence: PlaybackFence) => import('../platform/playback/types').NativeSleepEnd | undefined;
  /** The remote dock (Portico play-on handoff or a cast session). */
  beginRemote?: (value: RemoteDock) => Promise<void>;
  updateRemote?: (value: RemoteDock) => Promise<void>;
  dismissRemote?: (id: string) => Promise<void>;
  continueHere?: (id: string) => Promise<void>;
  cast?: (fence: PlaybackFence, anchorRef?: RefObject<View | null>) => Promise<void>;
  stop: (fence: PlaybackFence) => Promise<void>;
  open: (fence: PlaybackFence) => void;
}
