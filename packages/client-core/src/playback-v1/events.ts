import {serverDidNotAnswer} from '../no-answer.ts';
import {serverEventsFrom} from '../server-events.ts';
import {ResyncCoordinator, type ResyncReadContext, type ResyncRegistration} from '../resync-coordinator.ts';
/**
 * The one event feed: `GET /v1/events` as SSE, the only way the server sends it.
 *
 * - One subscription per device; features subscribe by type (`playback.changed`) or prefix
 *   (`group.`), never open their own streams or poll. The types are in server-events.ts.
 * - The cursor is the last event id, an opaque token; a reconnect resumes from it
 *   (`Last-Event-ID`). Never build or compare one.
 * - `stream.resync` (the client fell too far behind, or its cursor is from another profile or
 *   server run) tells every subscriber to refetch what it shows; they are told before the cursor
 *   moves past it.
 * - A stream that ends or fails is opened again, a little later each time it fails and never
 *   sooner than the server asked. There is no other transport to fall back to.
 * - Redelivered events (after a reconnect) are dropped by id.
 */
import type {V1Http} from './http.ts';
import type {ServerEvent} from './types.ts';

/** A raw SSE message (`readEventStream` in `sse.ts` produces these on web; Apple's XHR adapter too). */
export type RawStreamEvent = Readonly<{id?: string; event?: string; data: string; /** Local shared-stream invalidation, never a server cursor. */ resync?: boolean}>;

/**
 * Opens the SSE stream from `lastEventId`, calls `onEvent` for each message, and resolves when the
 * stream ends or rejects on failure (with `status` for an HTTP refusal).
 */
export type StreamOpener = ((lastEventId: string | undefined, onEvent: (event: RawStreamEvent) => void, signal: AbortSignal, onAlive?: () => void) => Promise<void>) & {
  /** Timestamp (ms) of the last wire chunk/heartbeat received on the active stream, if tracked. */
  lastFrameAt?: () => number;
};

export type EventsClientOptions = Readonly<{
  /** Not used: the feed is read only through `openStream`. Accepted so existing callers stay valid. */
  http?: V1Http;
  /** How the stream is opened. Without it the client never connects and only hears what is handed to `deliver`. */
  openStream?: StreamOpener;
  cursor?: string;
  backoffMs?: readonly number[];
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Retry jitter source; injectable for deterministic tests. */
  random?: () => number;
  /** Clock for stream age and directed waits; injectable for deterministic tests. */
  now?: () => number;
}>;

/** 512 validated 128-character IDs fit, including conservative indexing overhead. */
const RECENT_BYTES = 192 * 1024;
const recentBytes = (id: string): number => 96 + id.length * 2;

/** `answered`: the last failure was the server's own answer (a refusal), not a failure to get one. */
export type EventsStatus = Readonly<{mode: 'stream' | 'stopped'; connected: boolean; cursor?: string; failures: number; answered?: boolean}>;

type Listener = (event: ServerEvent) => void;

export class EventsClient {
  private readonly o: EventsClientOptions;
  /** Shared by imperative resync reads and the attached freshness hub. */
  readonly resyncReads: ResyncCoordinator;
  private listeners = new Map<string, Set<Listener>>();
  private anyListeners = new Set<Listener>();
  private resyncListeners = new Set<() => void>();
  private statusListeners = new Set<() => void>();
  private recent: string[] = [];
  private recentSet = new Set<string>();
  private recentSize = 0;
  private controller?: AbortController;
  private running = false;
  private status: EventsStatus;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;
  private now: () => number;
  private sleeping?: {timer: unknown; resolve: () => void};
  private activeStream?: {controller: AbortController; reopen: () => void};
  private lastActivityAt = 0;
  private directedWaitUntil = 0;

  constructor(options: EventsClientOptions) {
    this.o = options;
    this.resyncReads = new ResyncCoordinator(options);
    this.status = Object.freeze({mode: 'stopped', connected: false, cursor: options.cursor, failures: 0});
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.now = options.now ?? Date.now;
  }

  getStatus = (): EventsStatus => this.status;
  /**
   * Hear when the connection's state changes. The cursor moves with every event, so a move of the
   * cursor alone is recorded but not announced: a listener that reads something again on each
   * notification would otherwise do so for every event on the feed.
   */
  subscribeStatus = (fn: () => void) => { this.statusListeners.add(fn); return () => { this.statusListeners.delete(fn); }; };
  private setStatus(p: Partial<EventsStatus>) {
    const was = this.status, next = this.status = Object.freeze({...was, ...p});
    if (next.mode === was.mode && next.connected === was.connected && next.failures === was.failures && next.answered === was.answered) return;
    for (const l of [...this.statusListeners]) l();
  }

  /** Listen for one type (`playback.changed`) or a prefix ending in a dot (`group.`). */
  on(typeOrPrefix: string, listener: Listener): () => void {
    let set = this.listeners.get(typeOrPrefix);
    if (!set) { set = new Set(); this.listeners.set(typeOrPrefix, set); }
    set.add(listener);
    return () => { set!.delete(listener); };
  }

  /** Every event the feed delivers, whatever its type (the freshness hub reads them all). Stream control frames are not events. */
  onAny(listener: Listener): () => void { this.anyListeners.add(listener); return () => { this.anyListeners.delete(listener); }; }

  /** Refetch what you show: the server couldn't deliver everything since the cursor. */
  onResync(listener: () => void): () => void { this.resyncListeners.add(listener); return () => { this.resyncListeners.delete(listener); }; }

  /** Register current-state recovery; barriers install debt synchronously. */
  onResyncRead(read: (context: ResyncReadContext) => Promise<void>, options: {priority?: number; open?: boolean; admission?: 'external'} = {}): ResyncRegistration {
    return this.resyncReads.register(read, options);
  }

  /**
   * Whether the feed's position is known before it connects. Always false: the server says where
   * the stream starts in its first event, so the caller catches up once connected.
   */
  async prime(_signal?: AbortSignal): Promise<boolean> {
    return false;
  }

  start(): void {
    if (this.running || !this.o.openStream) return;
    this.running = true;
    this.controller = new AbortController();
    void this.loop(this.controller.signal);
  }

  stop(): void {
    this.running = false;
    this.activeStream = undefined;
    this.directedWaitUntil = 0;
    this.controller?.abort();
    if (this.sleeping) { this.clearTimer(this.sleeping.timer); this.sleeping.resolve(); this.sleeping = undefined; }
    this.setStatus({mode: 'stopped', connected: false});
  }

  /** Timestamp (ms) of the last observed stream activity (wire chunk, heartbeat, event, or attempt start). */
  lastFrameAt(): number {
    return Math.max(this.lastActivityAt, this.o.openStream?.lastFrameAt?.() ?? 0);
  }

  /**
   * Immediately reopen an open SSE stream if the last received frame/heartbeat age exceeds
   * `maxAgeMs` (e.g. after mobile suspension left a dead TCP socket), or wake a client backoff wait.
   */
  reopenIfStale(maxAgeMs = 25_000): boolean {
    if (!this.running || this.status.mode !== 'stream') return false;
    const now = this.now();
    if (this.activeStream && !this.activeStream.controller.signal.aborted) {
      if (now - this.lastFrameAt() > maxAgeMs) {
        this.activeStream.reopen();
        return true;
      }
      return false;
    }
    if (this.sleeping && now >= this.directedWaitUntil) {
      this.clearTimer(this.sleeping.timer);
      const wake = this.sleeping.resolve;
      this.sleeping = undefined;
      wake();
      return true;
    }
    return false;
  }

  /** Deliver one envelope (also used by tests and by platforms that receive events elsewhere). */
  deliver(event: ServerEvent): void {
    if (!event.id || event.id.length > 128) {
      // Alternate platform delivery has the same ID bound as the wire parser.
      return;
    }
    if (event.type === 'stream.resync') {
      // Every subscriber marks what it shows as stale before the cursor moves past the gap; a
      // throwing one must not keep the others from hearing it.
      this.resyncReads.invalidate();
      this.recent = []; this.recentSet.clear(); this.recentSize = 0;
      for (const listener of [...this.resyncListeners]) { try { listener(); } catch { /* the others still refetch */ } }
      this.setStatus({cursor: event.id});
      return;
    }
    if (this.recentSet.has(event.id)) return;
    const bytes = recentBytes(event.id);
    if (bytes <= RECENT_BYTES) { this.recent.push(event.id); this.recentSet.add(event.id); this.recentSize += bytes; }
    while (this.recent.length > 512 || this.recentSize > RECENT_BYTES) {
      const oldest = this.recent.shift()!;
      this.recentSet.delete(oldest); this.recentSize -= recentBytes(oldest);
    }
    // Dropping a remembered ID is ordinary bounded deduplication: if it is ever
    // replayed, normal event delivery invalidates its dependants. No global resync.
    this.setStatus({cursor: event.id});
    if (event.type.startsWith('stream.')) return;
    for (const l of [...this.anyListeners]) l(event);
    const exact = this.listeners.get(event.type);
    if (exact) for (const l of [...exact]) l(event);
    for (const [key, set] of this.listeners) {
      if (key.endsWith('.') && event.type.startsWith(key) && key !== event.type) for (const l of [...set]) l(event);
    }
  }

  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    let remaining = ms;
    do {
      if (signal.aborted) return;
      // Long Retry-After values must not overflow a platform timer into an immediate retry.
      const chunk = Math.min(remaining, 2_147_483_647);
      await new Promise<void>(resolve => {
        const timer = this.setTimer(() => { this.sleeping = undefined; resolve(); }, chunk);
        this.sleeping = {timer, resolve};
      });
      remaining -= chunk;
    } while (remaining > 0 && !signal.aborted);
  }

  private backoff(failures: number): number {
    const b = this.o.backoffMs ?? [1000, 2000, 5000, 10_000, 30_000];
    const base = Math.max(1, b[Math.min(failures - 1, b.length - 1)] ?? 30_000);
    const random = Math.max(0, Math.min(1, (this.o.random ?? Math.random)()));
    return Math.round(base * (0.75 + random * 0.5));
  }

  /**
   * A wait the server asked for is a floor, and every client was told the same one: each waits
   * up to a quarter longer, at random, so they do not all reconnect in the same instant.
   */
  private spread(floorMs: number): number {
    const random = Math.max(0, Math.min(1, (this.o.random ?? Math.random)()));
    return Math.round(floorMs * (1 + random * 0.25));
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (this.running && !signal.aborted) {
      this.setStatus({mode: 'stream'});
      try {
        const reconnectAfter = await this.streamOnce(signal);
        if (signal.aborted) break;
        failures = 0;
        this.setStatus({failures: 0, answered: undefined});
        if (reconnectAfter) await this.sleep(this.spread(reconnectAfter), signal);
      } catch (e) {
        if (signal.aborted) break;
        failures++;
        this.setStatus({connected: false, failures, answered: !serverDidNotAnswer(e)});
        const directed = (e as {retryAfterMs?: unknown} | null)?.retryAfterMs;
        const minimum = typeof directed === 'number' && Number.isFinite(directed) && directed > 0 ? directed : 0;
        const directedWait = minimum ? this.spread(minimum) : 0;
        this.directedWaitUntil = directedWait ? this.now() + directedWait : 0;
        await this.sleep(Math.max(this.backoff(failures), directedWait), signal);
        this.directedWaitUntil = 0;
      }
    }
  }

  /** One SSE connection. Resolves with a delay before reconnecting, or 0. */
  private async streamOnce(signal: AbortSignal): Promise<number> {
    let reconnectAfter: number | undefined, answered = false, reopened = false;
    const inner = new AbortController();
    const abort = () => inner.abort();
    const active = {controller: inner, reopen: () => { reopened = true; inner.abort(); }};
    this.activeStream = active;
    this.lastActivityAt = this.now();
    signal.addEventListener('abort', abort, {once: true});
    try {
      await this.o.openStream!(this.status.cursor, raw => {
        if (signal.aborted || inner.signal.aborted) return;
        this.lastActivityAt = this.now();
        this.setStatus({connected: true});
        if (signal.aborted) return;
        if (raw.resync) {
          this.resyncReads.invalidate();
          for (const listener of [...this.resyncListeners]) {try {listener();} catch { /* Install every consumer’s debt. */ }}
          return;
        }
        for (const event of serverEventsFrom(raw)) {
          answered = true;
          this.deliver(event);
        }
      }, inner.signal, () => {
        if (signal.aborted || inner.signal.aborted) return;
        answered = true;
        this.lastActivityAt = this.now();
        this.setStatus({connected: true});
      });
      // The server ends every stream after a while and the feed opens the next from where it stood.
      // A stream that said nothing at all before ending is still a failure (a proxy holding it back).
      if (answered) reconnectAfter = 1000;
    } catch (e) {
      if (!inner.signal.aborted || signal.aborted) throw e;
    } finally {
      if (this.activeStream === active) this.activeStream = undefined;
      signal.removeEventListener('abort', abort);
      if (!signal.aborted) this.setStatus({connected: false});
    }
    if (reopened && !signal.aborted) return 0;
    // A proxy or platform may close a stream that never said anything. Treat it as a failure,
    // so repeated quiet ends back off instead of spinning.
    if (reconnectAfter === undefined && !signal.aborted) throw new Error('event_stream_closed');
    return reconnectAfter ?? 0;
  }
}
