import {sameFence, type DockPlayback, type PlaybackFence, type RemoteDock} from '../../../../packages/player-core/src/index.ts';
import type {WebPlaybackPresentation, WebPlaybackRuntimeSnapshot} from '../../platform/playback';

export function sameOptionalFence(a: PlaybackFence | undefined, b: PlaybackFence | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameFence(a, b);
}

function sameControls(a: WebPlaybackPresentation['controls'], b: WebPlaybackPresentation['controls']): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function sameDockPlayback(a: DockPlayback | null, b: DockPlayback | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.playing === b.playing && a.expanded === b.expanded && a.queue === b.queue && sameFence(a.fence, b.fence);
}

function sameRemoteDock(a: RemoteDock | null, b: RemoteDock | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.kind === b.kind && a.phase === b.phase && a.sequence === b.sequence && a.stoppedAtMs === b.stoppedAtMs && sameDockPlayback(a.playback, b.playback);
}

function samePresentationStructure(a: WebPlaybackPresentation | undefined, b: WebPlaybackPresentation | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind
    && a.subject === b.subject
    && a.posterUrl === b.posterUrl
    && a.backdropUrl === b.backdropUrl
    && a.durationSeconds === b.durationSeconds
    && a.playing === b.playing
    && a.expanded === b.expanded
    && a.finished === b.finished
    && a.volume === b.volume
    && a.muted === b.muted
    && a.rate === b.rate
    && a.policy?.attention === b.policy?.attention
    && a.policy?.finished === b.policy?.finished
    && a.seekWindow?.startSeconds === b.seekWindow?.startSeconds
    && a.seekWindow?.endSeconds === b.seekWindow?.endSeconds
    && sameFence(a.fence, b.fence)
    && sameControls(a.controls, b.controls);
}

function samePresentationsList(a: readonly WebPlaybackPresentation[], b: readonly WebPlaybackPresentation[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (!samePresentationStructure(a[index], b[index])) return false;
  }
  return true;
}

/** Structural equality for `WatchPlayback`: ignores 2-4 Hz position/buffer ticks so inactive
 * surfaces and parent hooks never re-render while only playback time advances. What a player panel shows but the
 * snapshot does not carry (subtitle search and style, the sleep timer) arrives as `panelRevision`. */
export function playbackStructuralEqual(a: WebPlaybackRuntimeSnapshot, b: WebPlaybackRuntimeSnapshot): boolean {
  if (a === b) return true;
  return a.disposed === b.disposed
    && a.authority === b.authority
    && a.nativeVideoSurfaceActive === b.nativeVideoSurfaceActive
    && a.problem === b.problem
    && a.startFailure === b.startFailure
    && a.capacityWait === b.capacityWait
    && a.starting === b.starting
    && a.startTimedOut === b.startTimedOut
    && a.local === b.local
    && a.subject === b.subject
    && a.queueView === b.queueView
    && a.bookChapters === b.bookChapters
    && a.session === b.session
    && a.offers === b.offers
    && a.options === b.options
    && a.panelRevision === b.panelRevision
    && sameOptionalFence(a.fence, b.fence)
    && a.playback.phase === b.playback.phase
    && a.playback.intent === b.playback.intent
    && a.playback.error === b.playback.error
    && a.playback.intentId === b.playback.intentId
    && a.playback.playbackRun === b.playback.playbackRun
    && a.playback.listeningNotice === b.playback.listeningNotice
    && a.playback.preparation === b.playback.preparation
    && a.playback.linear === b.playback.linear
    && samePresentationStructure(a.presentation, b.presentation)
    && samePresentationsList(a.presentations, b.presentations)
    && sameDockPlayback(a.dock.local, b.dock.local)
    && sameDockPlayback(a.dock.parkedAudio, b.dock.parkedAudio)
    && sameDockPlayback(a.dock.resumeVideo, b.dock.resumeVideo)
    && sameRemoteDock(a.dock.remote, b.dock.remote);
}

/** Structural equality for `RegisteredWatchPlayback`: ignores 2-4 Hz ticks for all VOD, music,
 * audiobook, and collapsed playback; expanded live channels update on whole-second changes for the live rail. */
export function watchRouteSnapshotEqual(a: WebPlaybackRuntimeSnapshot, b: WebPlaybackRuntimeSnapshot): boolean {
  if (!playbackStructuralEqual(a, b)) return false;
  if (b.fence?.kind === 'channel' && b.dock.local?.expanded === true) {
    return Math.floor(a.presentation?.positionSeconds ?? -1) === Math.floor(b.presentation?.positionSeconds ?? -1);
  }
  return true;
}
