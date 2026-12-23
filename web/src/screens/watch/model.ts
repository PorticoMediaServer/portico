import {sameFence} from '../../../../packages/player-core/src/index.ts';
import type {WebPlaybackAction, WebPlaybackRuntimeSnapshot, WebShellPlaybackRuntime} from '../../platform/playback';

export type WatchIntent = Pick<WebPlaybackAction, 'kind' | 'seconds' | 'volume' | 'direction' | 'chapterId'>;
export type WatchCommands = Pick<WebShellPlaybackRuntime, 'getSnapshot' | 'onAction'>;

/** Only the current engine can offer frame stepping; a browser seek is never a substitute. */
export function watchStepIntent(runtime: Pick<WebShellPlaybackRuntime, 'getSnapshot' | 'speedChoices' | 'canStepFrame'>,
  shown: WebPlaybackRuntimeSnapshot, key: string): WatchIntent | null {
  if (!['<', '>', ',', '.'].includes(key)) return null;
  const live = runtime.getSnapshot(), fence = shown.fence, presentation = shown.presentation;
  if (!fence || !live.fence || shown.disposed || live.disposed || shown.authority !== live.authority || !sameFence(fence, live.fence)
    || !presentation?.expanded || presentation.kind !== 'video' || presentation.finished || !sameFence(presentation.fence, fence)
    || live.dock.remote?.phase === 'playing') return null;
  if (key === '<' || key === '>') return runtime.speedChoices(fence).length ? {kind: 'step-speed', direction: key === '<' ? -1 : 1} : null;
  return !presentation.playing && runtime.canStepFrame(fence) ? {kind: 'step-frame', direction: key === ',' ? -1 : 1} : null;
}

/** A retained render or an old keyboard closure cannot command a new playback. */
export async function dispatchWatch(runtime: WatchCommands, shown: WebPlaybackRuntimeSnapshot, intent: WatchIntent): Promise<void> {
  const current = runtime.getSnapshot();
  if (shown.disposed || current.disposed || current.dock.remote?.phase === 'playing' || !shown.fence || !current.fence || !sameFence(shown.fence, current.fence)
    || shown.authority !== current.authority) throw new Error('stale_watch_command');
  await runtime.onAction({...intent, fence: shown.fence});
}

export function watchSeekBounds(snapshot: WebPlaybackRuntimeSnapshot): Readonly<{start: number; end: number}> | null {
  const presentation = snapshot.presentation;
  if (!presentation || !presentation.controls.includes('seek')) return null;
  const start = presentation.seekWindow?.startSeconds ?? 0, end = presentation.seekWindow?.endSeconds ?? presentation.durationSeconds;
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start ? {start, end} : null;
}
/** Where the line is drawn, 0 to 1. With no seek window (the runtime offers no seek once playback has ended), it still
 * says where playback is, from the position over the length, rather than jumping back to the start. */
export function watchLineValue(bounds: Readonly<{start: number; end: number}> | null, position: number, duration: number): number {
  if (bounds) return (position - bounds.start) / (bounds.end - bounds.start);
  return duration > 0 && Number.isFinite(position) ? Math.min(1, Math.max(0, position / duration)) : 0;
}
export function watchSeek(snapshot: WebPlaybackRuntimeSnapshot, position: number): number | null {
  const bounds = watchSeekBounds(snapshot);
  return bounds && Number.isFinite(position) ? Math.min(bounds.end, Math.max(bounds.start, position)) : null;
}
export function watchClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const whole = Math.floor(seconds), hours = Math.floor(whole / 3600), minutes = Math.floor(whole / 60) % 60, rest = whole % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${Math.floor(whole / 60)}:${String(rest).padStart(2, '0')}`;
}
export function watchIsPortrait(width: number, height: number): boolean {
  return width < 1024 && height > width;
}
/** Shortcut capture stays out of text fields, sliders, menus and other modal surfaces. `timeline` is the player's own
 * position line: it keeps the focus after a click and takes its own arrow keys, so every other key is still the player's. */
export function watchShortcutTarget(target: EventTarget | null, timeline?: EventTarget | null): boolean {
  if (timeline && target === timeline) return false;
  return typeof Element !== 'undefined' && target instanceof Element && !!target.closest('input,textarea,select,[contenteditable="true"],[role="slider"],[role="menu"],[role="dialog"],[role="alertdialog"]');
}

/** Trailing debounce for rapid consecutive timeline scrubs on converted streams so scrub storms
 * update the scrubber immediately without spawning redundant transcode restarts. */
export const CONVERTED_SCRUB_DEBOUNCE_MS = 250;

export function isConvertedStream(snapshot: WebPlaybackRuntimeSnapshot): boolean {
  return snapshot.playback.session?.converting === true || snapshot.session?.presentation.route === 'converted';
}

export function createConvertedScrubCoalescer<T>(
  dispatch: (payload: T) => void,
  delayMs = CONVERTED_SCRUB_DEBOUNCE_MS,
  timers: Readonly<{setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (id: unknown) => void}> = {
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: id => clearTimeout(id as ReturnType<typeof setTimeout>),
  },
) {
  let timer: unknown;
  let pending: T | undefined;
  return {
    schedule(payload: T, coalesce: boolean) {
      if (timer !== undefined) { timers.clearTimer(timer); timer = undefined; }
      if (!coalesce) {
        pending = undefined;
        dispatch(payload);
        return;
      }
      pending = payload;
      timer = timers.setTimer(() => {
        const next = pending;
        timer = undefined;
        pending = undefined;
        if (next !== undefined) dispatch(next);
      }, delayMs);
    },
    cancel() {
      if (timer !== undefined) { timers.clearTimer(timer); timer = undefined; }
      pending = undefined;
    },
  };
}
