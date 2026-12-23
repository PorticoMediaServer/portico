/**
 * The device's one event feed on every platform: how its stream is opened, when it runs, and how
 * several windows of one browser share it.
 *
 * - `eventStreamOpener` turns "fetch this path with these headers" (the browser's streaming
 *   `fetch`, the apps' native reader, Vega's) into the opener `EventsClient` takes. It adds what
 *   every platform needs and none of them gives for free: the resume header, a refusal read as a
 *   status, and a watchdog. A proxy that holds the response back, or a connection that has died
 *   without closing, looks like a stream with nothing to say; the server sends a line every 20
 *   seconds, so silence for much longer than that is a failure and the client goes on to its
 *   next attempt.
 * - `runEventFeed` starts the feed while the app is in front (or playing) and stops it a little
 *   after it leaves. A stopped feed makes no requests; a restarted one resumes from the last
 *   event it saw, so nothing in between is lost.
 * - `sharedStreamOpener` lets the windows of one browser hold one stream between them. The
 *   server keeps one stream per installation and retires the old one when a new one opens, so
 *   two tabs that each opened their own would take it from each other for ever. One tab holds
 *   it and passes each event to the others.
 *
 * No DOM types and no React Native: the platform hands in the few things that differ.
 */
import {readEventStream} from './sse.ts';
import {parseRetryAfter} from './timer.ts';
import type {EventsClient, RawStreamEvent, StreamOpener} from './playback-v1/events.ts';
import type {FreshnessHub} from './freshness-hub.ts';
import type {HttpLocalApi} from './index.ts';
import {routePath} from '../../contracts/src/route-paths.ts';

type Timers = Readonly<{setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (timer: unknown) => void}>;
const setT = (t: Timers | undefined) => t?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
const clearT = (t: Timers | undefined) => t?.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));

export type EventStreamFetch = (headers: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<Response>;

/** Browser SSE request policy. Stream sharing, visibility and reconnect remain
 * with the existing feed; read the current route and bearer at each opening, and
 * trigger auth recovery once on HTTP 401 instead of looping with a dead token. */
export async function openBrowserEventFeed(
  api: Pick<HttpLocalApi, 'routeFetch' | 'baseUrl'> & Partial<Pick<HttpLocalApi, 'recoverAuth'>>,
  token: () => string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<Response> {
  const sent = token();
  const response = await api.routeFetch(api.baseUrl + routePath('get_events'), {signal, cache: 'no-store', headers: {...headers, Authorization: 'Bearer ' + sent}});
  if (response.status === 401 && sent && api.recoverAuth && !signal.aborted) {
    const next = await api.recoverAuth(sent, signal);
    if (next && next !== sent && !signal.aborted) {
      try { await (response.body as unknown as {cancel?: () => Promise<void>} | null)?.cancel?.(); } catch { /* nothing to release */ }
      return api.routeFetch(api.baseUrl + routePath('get_events'), {signal, cache: 'no-store', headers: {...headers, Authorization: 'Bearer ' + next}});
    }
  }
  return response;
}

/** How long after its last frame a stream is still taken to be alive when the app comes back to the
 * front: the server's 20-second heartbeat and an allowance for delivery. */
export const EVENT_STREAM_HEARTBEAT_MS = 25_000;
/** Default watchdog silence limit for an open SSE stream (two missed heartbeats and an allowance). */
export const EVENT_STREAM_QUIET_MS = 45_000;

export type NativeEventStreamOptions = EventStreamOpenerOptions & Readonly<{
  /** Invoked on HTTP 401 with the rejected bearer token; returns a fresh token to retry once. */
  onUnauthorized?: (rejectedToken: string, signal: AbortSignal) => Promise<string | undefined>;
}>;

/** The device's feed over a phone or TV's own stream transport: the same route and sign-in as the
 * browser's, with the token in use at each connect and one 401 recovery retry when wired. */
export function nativeEventStream(
  open: (path: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>,
  token: () => string,
  options?: NativeEventStreamOptions,
): StreamOpener {
  return eventStreamOpener(async (headers, signal) => {
    const sent = token();
    const response = await open(routePath('get_events'), {...headers, Authorization: 'Bearer ' + sent}, signal);
    if (response.status === 401 && sent && options?.onUnauthorized && !signal.aborted) {
      const next = await options.onUnauthorized(sent, signal);
      if (next && next !== sent && !signal.aborted) {
        try { await (response.body as unknown as {cancel?: () => Promise<void>} | null)?.cancel?.(); } catch { /* nothing to release */ }
        return open(routePath('get_events'), {...headers, Authorization: 'Bearer ' + next}, signal);
      }
    }
    return response;
  }, options);
}

export type EventStreamOpenerOptions = Timers & Readonly<{
  /** The longest the first bytes may take once the response has begun. */
  firstByteMs?: number;
  /** The longest an open stream may say nothing at all (the server's heartbeat is 20 seconds). */
  quietMs?: number;
  /** Clock for recording the last received frame/heartbeat timestamp. */
  now?: () => number;
}>;

function failure(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(code), {code}, extra);
}

function retryAfterMs(response: Response): number | undefined {
  let header: string | null = null;
  try { header = response.headers?.get?.('Retry-After') ?? null; } catch { header = null; }
  return parseRetryAfter(header);
}

/** An `EventsClient` stream opener over any way of fetching a streaming response. */
export function eventStreamOpener(fetchStream: EventStreamFetch, options: EventStreamOpenerOptions = {}): StreamOpener {
  const firstByteMs = options.firstByteMs ?? 10_000, quietMs = options.quietMs ?? EVENT_STREAM_QUIET_MS;
  const setTimer = setT(options), clearTimer = clearT(options), now = options.now ?? Date.now;
  let lastFrame = 0;
  const opener: StreamOpener = async (lastEventId, onEvent, signal, onAlive) => {
    const inner = new AbortController();
    let problem: Error | undefined, timer: unknown;
    const stop = () => inner.abort();
    if (signal.aborted) return;
    lastFrame = now();
    signal.addEventListener('abort', stop, {once: true});
    const watch = (ms: number, code: string) => {
      if (timer !== undefined) clearTimer(timer);
      timer = setTimer(() => { timer = undefined; problem = failure(code); inner.abort(); }, ms);
    };
    try {
      watch(firstByteMs + quietMs, 'event_stream_unanswered');
      const response = await fetchStream({Accept: 'text/event-stream', ...(lastEventId ? {'Last-Event-ID': lastEventId} : {})}, inner.signal);
      if (!response.ok) {
        try { await (response.body as unknown as {cancel?: () => Promise<void>} | null)?.cancel?.(); } catch { /* nothing to release */ }
        throw failure('event_stream_refused', {status: response.status, retryAfterMs: retryAfterMs(response)});
      }
      if (!response.body) throw failure('event_stream_unsupported', {status: 405});
      const contentType = response.headers?.get?.('content-type');
      const isEventStream = !contentType || contentType.toLowerCase().includes('text/event-stream');
      watch(firstByteMs, 'event_stream_silent');
      // Every read that brings bytes (an event, or only the server's heartbeat) restarts the watchdog.
      const source = (response.body as unknown as {getReader(): {read(): Promise<{value?: Uint8Array | string; done: boolean}>; cancel(): Promise<void>; releaseLock(): void}}).getReader();
      const watched = {
        ok: true, status: response.status, body: {getReader: () => ({
          read: async () => { const piece = await source.read(); if (!piece.done) { lastFrame = now(); watch(quietMs, 'event_stream_silent'); } return piece; },
          cancel: () => source.cancel(),
          releaseLock: () => source.releaseLock(),
        })},
      } as unknown as Response;
      await readEventStream(
        watched,
        event => onEvent({id: event.id || undefined, event: event.event, data: event.data}),
        inner.signal,
        () => { if (isEventStream && !inner.signal.aborted) { lastFrame = now(); onAlive?.(); } },
      );
      if (problem) throw problem;
    } catch (error) {
      if (problem) throw problem;
      if (signal.aborted) return;
      throw error;
    } finally {
      if (timer !== undefined) clearTimer(timer);
      signal.removeEventListener('abort', stop);
      inner.abort();
    }
  };
  opener.lastFrameAt = () => lastFrame;
  return opener;
}

export type EventFeedEnvironment = Timers & Readonly<{
  /** The app is in front of the person (a visible tab, an active app). */
  visible(): boolean;
  onVisibility(listener: () => void): () => void;
  /** Something that needs the feed while out of sight is going on (playback, a room, casting). */
  busy?(): boolean;
  onBusy?(listener: () => void): () => void;
  /** Opt-in runnable ownership (paused/parked/resumable work), independent of playing. */
  retain?(): boolean;
  onRetain?(listener: () => void): () => void;
  /** How long after leaving the foreground the feed is held before it is stopped. */
  graceMs?: number;
  /** Maximum quiet frame age on foreground resume before reopening the stream immediately. */
  staleOnResumeMs?: number;
}>;

/**
 * Runs `events` while the app is in front or busy, tells `hub` whether the app is in front, and
 * returns the way to stop. The feed is the caller's: it is stopped here, never disposed.
 */
export function runEventFeed(events: EventsClient, hub: FreshnessHub | undefined, env: EventFeedEnvironment): () => void {
  const setTimer = setT(env), clearTimer = clearT(env), graceMs = env.graceMs ?? 30_000;
  const staleOnResumeMs = env.staleOnResumeMs ?? EVENT_STREAM_HEARTBEAT_MS;
  let timer: unknown, stopped = false;
  const wanted = () => env.visible() || !!env.busy?.() || !!env.retain?.();
  let wasVisible: boolean | undefined, wasWanted: boolean | undefined;
  const follow = () => {
    if (stopped) return;
    const isVisible = env.visible(), isWanted = wanted();
    // `onBusy` may fire with every tick of a player: only a change of state does anything.
    if (isVisible === wasVisible && isWanted === wasWanted) return;
    const resumed = wasVisible === false && isVisible;
    wasVisible = isVisible;
    wasWanted = isWanted;
    events.resyncReads.setActive(isVisible);
    hub?.setActive(isVisible);
    if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    if (isWanted) {
      if (events.getStatus().mode === 'stopped') events.start();
      else if (resumed) events.reopenIfStale?.(staleOnResumeMs);
      return;
    }
    if (events.getStatus().mode === 'stopped') return;
    if (graceMs <= 0) { events.stop(); return; }
    timer = setTimer(() => { timer = undefined; if (!stopped && !wanted()) events.stop(); }, graceMs);
  };
  const offVisibility = env.onVisibility(follow);
  const offBusy = env.onBusy?.(follow);
  const offRetain = env.onRetain?.(follow);
  follow();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimer(timer);
    offVisibility(); offBusy?.(); offRetain?.();
    events.stop();
  };
}

/** What `sharedStreamOpener` needs of the browser: a named exclusive lock and a channel between windows. */
export type SharedStreamEnvironment = Readonly<{
  /**
   * Runs `work` while holding the lock `name`; resolves when `work` does. Rejects if `signal` aborts
   * first. (Web Locks, or leases where a plain-HTTP page has none.) A lock that can be lost while
   * held (a lease another window took over) aborts `held`, and the holder stops.
   */
  lock(name: string, signal: AbortSignal, work: (held?: AbortSignal) => Promise<void>): Promise<void>;
  /** A channel every window of this browser on this origin can post to and hear. (BroadcastChannel.) */
  channel(name: string): {post(message: unknown): void; listen(listener: (message: unknown) => void): () => void; close(): void};
}>;

type Relay = {kind: 'event'; event: RawStreamEvent} | {kind: 'open'; cursor?: string} | {kind: 'lost'} | {kind: 'who'};
const relay = (message: unknown): Relay | undefined => {
  const m = message as {kind?: unknown; event?: {id?: unknown; event?: unknown; data?: unknown}; cursor?: unknown} | null;
  if (!m || typeof m !== 'object') return undefined;
  if (m.kind === 'open') return {kind: 'open', cursor: typeof m.cursor === 'string' && m.cursor.length <= 128 ? m.cursor : undefined};
  if (m.kind === 'lost' || m.kind === 'who') return {kind: m.kind};
  if (m.kind !== 'event' || !m.event || typeof m.event.data !== 'string' || m.event.data.length > 262144) return undefined;
  return {kind: 'event', event: {id: typeof m.event.id === 'string' ? m.event.id : undefined, event: typeof m.event.event === 'string' ? m.event.event : undefined, data: m.event.data}};
};

/**
 * One stream for every window of a browser signed in to the same server as the same viewer
 * (`name` says which). The window holding the lock opens the real stream with `open` and posts
 * what arrives; the others hear it on the channel as if it were their own stream. When the
 * holder closes, hides or loses the stream, the next window takes over from the last event it
 * heard, so the server replays anything in between.
 */
export function sharedStreamOpener(name: string, open: StreamOpener, env: SharedStreamEnvironment): StreamOpener {
  let lastFrame = 0;
  const shared: StreamOpener = async (lastEventId, onEvent, signal, onAlive) => {
    if (signal.aborted) return;
    lastFrame = Date.now();
    // Everything this call starts (its place in the queue for the lock, its stream) ends with it.
    const inner = new AbortController();
    const stop = () => inner.abort();
    signal.addEventListener('abort', stop, {once: true});
    const channel = env.channel(name);
    let acknowledged = false;
    let last = lastEventId, holding = false, failed: unknown, lost: (() => void) | undefined;
    // Tell the feed the stream is alive without fabricating a domain event or moving the cursor.
    const alive = () => { if (!inner.signal.aborted) { lastFrame = Date.now(); if (onAlive) onAlive(); else onEvent({data: '{}'}); } };
    const heard = (event: RawStreamEvent) => {
      if (inner.signal.aborted) return;
      lastFrame = Date.now();
      if (event.id) last = event.id;
      onEvent(event);
    };
    const off = channel.listen(message => {
      const m = relay(message);
      if (!m) return;
      if (holding) { if (m.kind === 'who') channel.post({kind: 'open', cursor: last}); return; }
      if (m.kind === 'event') heard(m.event);
      else if (m.kind === 'open') {
        // The leader cannot replay what this tab missed while absent. Invalidate once, without
        // manufacturing a server cursor or refetching on every acknowledgement.
        if (!acknowledged && m.cursor !== lastEventId) onEvent({data: '{}', resync: true});
        acknowledged = true;
        alive();
      }
      else if (m.kind === 'lost') lost?.();
    });
    try {
      // While another window holds the stream, this one hears it. A holder that loses its stream
      // says so, and this call ends as a lost stream would: every window then knows the feed is down.
      const dropped = new Promise<void>(resolve => { lost = resolve; });
      channel.post({kind: 'who'});
      const held = env.lock(name, inner.signal, async lease => {
        if (inner.signal.aborted) return;
        holding = true;
        // The stream ends with this call, or when the lock is lost to another window.
        const stream = new AbortController();
        const end = () => stream.abort();
        const taken = () => { if (!inner.signal.aborted) failed = failure('event_stream_lock'); stream.abort(); };
        inner.signal.addEventListener('abort', end, {once: true});
        lease?.addEventListener('abort', taken, {once: true});
        try {
          if (lease?.aborted) taken();
          else {
            channel.post({kind: 'open', cursor: last});
            await open(
              last,
              event => { if (!stream.signal.aborted) { channel.post({kind: 'event', event}); heard(event); } },
              stream.signal,
              () => { if (!stream.signal.aborted) { channel.post({kind: 'open', cursor: last}); alive(); } },
            );
          }
        } catch (error) {
          failed ??= error ?? failure('event_stream_failed');
        } finally {
          inner.signal.removeEventListener('abort', end);
          lease?.removeEventListener('abort', taken);
          holding = false;
          channel.post({kind: 'lost'});
        }
      }).catch(error => { if (!inner.signal.aborted) failed = error ?? failure('event_stream_lock'); });
      await Promise.race([held, dropped]);
      if (holding) await held;
      else if (!failed && !signal.aborted) failed = failure('event_stream_closed');
      if (failed && !signal.aborted) throw failed;
    } finally {
      signal.removeEventListener('abort', stop);
      inner.abort();
      off();
      channel.close();
    }
  };
  shared.lastFrameAt = () => Math.max(lastFrame, open.lastFrameAt?.() ?? 0);
  return shared;
}
