/**
 * One engine-failure command, adapted the same way on every client: the browser tab and the
 * native apps tell the server that the engine could not play the current session's presentation,
 * and the server re-plans that same session another way. The detail is display-ready text and the
 * position is the picture's place in milliseconds; neither may carry control characters or a
 * negative position. The result says only whether playback escalates (the server re-planned it)
 * or not; a transient failure returns `null` so the caller keeps its own retry policy.
 *
 * Everything platform-specific stays in the caller's ports: which controller holds the session,
 * how the re-planned session is remembered, how listeners are told and how the service's session
 * shape is produced. The command is not a licence to change failure codes, to replay a
 * noncurrent session, or to move engine attachment, progress and end reporting in here.
 */
import {PlaybackApiError} from './playback-v1/http.ts';
import type {PlayerFailureCode} from './client-profile.ts';

export type PlayerFailureCommandResult<P> = Readonly<{
  escalates: boolean;
  session?: P;
  /** True when the session is already gone/replaced (404/410) and controller lifecycle owns recovery. */
  handled?: boolean;
}>;

export type PlayerFailureCommand = Readonly<{
  /** The session the caller captured; a different current session is not commanded. */
  sessionId: string;
  code: PlayerFailureCode;
  detail: string;
  positionSeconds: number;
  /** The presentation generation that failed; makes PATCH idempotent and fences stale reports. */
  generation?: number;
}>;

export type PlayerFailureCommandPorts<S, P> = Readonly<{
  /** The session the controller holds now, if it holds one. */
  current: () => string | undefined;
  /** The controller's re-plan of that captured session: `undefined` when it no longer holds it. */
  change: (failure: Readonly<{code: PlayerFailureCode; detail: string; generation?: number}>, positionMs: number) => Promise<S | undefined>;
  /** Remember the re-planned session before anyone is notified. */
  retain: (session: S) => S;
  /** Tell the change listeners; after `retain`, before the result reaches the caller. */
  changed: (session: S) => void;
  /** The public playback shape for that session. */
  playback: (session: S) => P;
  /** Optional abort signal cancelling any pending transient retry delay. */
  signal?: AbortSignal;
  /** Injectable wait between transient PATCH retries (defaults to `setTimeout`). */
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Backoff schedule for transient PATCH retries (defaults to `[400, 1200]`). */
  retryDelaysMs?: readonly number[];
}>;

export const FAILURE_PATCH_RETRY_DELAYS_MS: readonly number[] = Object.freeze([400, 1200]);

const defaultDelay = (ms: number, signal?: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal?.aborted) { resolve(); return; }
  const onAbort = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  (timer as {unref?: () => void}).unref?.();
  signal?.addEventListener('abort', onAbort, {once: true});
});

/** Transient PATCH errors safe to retry because `failure.generation` makes the server handler idempotent. */
export function isTransientFailurePatchError(error: unknown): boolean {
  if (error instanceof PlaybackApiError) {
    return error.status === 408 || error.status === 429 || error.status >= 500 || error.code === 'conversion_capacity';
  }
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  return error instanceof Error;
}

function sessionGenerationOf(session: unknown): number | undefined {
  if (!session || typeof session !== 'object') return undefined;
  const s = session as {generation?: unknown; presentation?: {generation?: unknown}};
  if (typeof s.presentation?.generation === 'number') return s.presentation.generation;
  if (typeof s.generation === 'number') return s.generation;
  return undefined;
}

/** Control characters become spaces and the detail is bounded: it is stored and shown as text. */
export function playerFailureDetail(detail: string): string {
  return detail.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500);
}

/** A non-negative millisecond position, rounded as the engines report it. */
export function playerFailurePositionMs(positionSeconds: number): number {
  return Math.max(0, Math.round(positionSeconds * 1000));
}

/** The exact adaptation: current session, generation-fenced re-plan with transient retries, retain, notify, map. */
export async function playerFailureCommand<S, P>(ports: PlayerFailureCommandPorts<S, P>, command: PlayerFailureCommand): Promise<PlayerFailureCommandResult<P> | null> {
  if (ports.current() !== command.sessionId) return {escalates: false};
  const failure = {
    code: command.code,
    detail: playerFailureDetail(command.detail),
    ...(command.generation !== undefined ? {generation: command.generation} : {}),
  };
  const positionMs = playerFailurePositionMs(command.positionSeconds);
  const delays = ports.retryDelaysMs ?? FAILURE_PATCH_RETRY_DELAYS_MS;
  const wait = ports.delay ?? defaultDelay;

  let updated: S | undefined;
  for (let attempt = 0; ; attempt++) {
    if (ports.current() !== command.sessionId) return {escalates: false};
    try {
      updated = await ports.change(failure, positionMs);
      break;
    } catch (e) {
      if (e instanceof PlaybackApiError) {
        // unsupported_media: that was the last way to deliver the file.
        if (e.code === 'unsupported_media') return {escalates: false};
        // 404/410 (session ended, lapsed, or 410 stream_replaced): controller lifecycle owns recovery;
        // distinguish from unsupported_media so PlaybackService does not race onLeaseExpired / refresh.
        if (e.status === 404 || e.status === 410) return {escalates: false, handled: true};
      }
      if (attempt < delays.length && isTransientFailurePatchError(e)) {
        await wait(delays[attempt]!, ports.signal);
        continue;
      }
      return null;
    }
  }

  if (!updated) return {escalates: false};
  const nextGen = sessionGenerationOf(updated);
  if (command.generation !== undefined && nextGen !== undefined && nextGen <= command.generation) {
    return {escalates: false};
  }
  try {
    const session = ports.retain(updated);
    ports.changed(session);
    return {escalates: true, session: ports.playback(session)};
  } catch {
    return null;
  }
}
