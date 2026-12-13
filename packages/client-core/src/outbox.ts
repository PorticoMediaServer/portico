import {outboxKind, stateBatchPath} from './outbox-routes.ts';
import {nextDelay, systemScheduler, type Scheduler} from './timer.ts';

/**
 * The writes a person makes while the server is out of reach: watched, favourite, rating, My List,
 * list and playlist edits, and the final position of a stop. Each is kept on the device until the
 * server answers it.
 *
 * An entry's id is its idempotency key, so sending it again is safe. A 2xx answer means it is saved
 * and the entry is deleted. No answer, a 5xx, a redirect, a 429 or an ended sign-in keeps it for another try.
 * Entries are sent in the order they were made. One the server keeps failing on (a 5xx) holds back only
 * the later edits to the same item or list; the rest go ahead.
 * Any other 4xx deletes it and the person is told once. Entries belong to an account and profile:
 * they are sent only while that profile is the one signed in, wait across a new sign-in, and are
 * dropped (and reported) after 30 days. An empty outbox does nothing at all.
 */
export type OutboxScope = Readonly<{serverId: string; authority: string; accountId: string; profileId: string}>;
/** `headers` holds only what the request itself needs again (`If-Match`, a patch `Content-Type`), never a credential. */
export type OutboxWrite = Readonly<{id: string; method: string; path: string; body?: unknown; headers?: Readonly<Record<string, string>>}>;
export type OutboxEntry = OutboxWrite & Readonly<{scope: OutboxScope; createdAt: number; attempts: number}>;
/** `retryAfterMs` is the wait the server asked for, already read from its Retry-After header. */
export type OutboxAnswer = Readonly<{status: number; headers?: Readonly<Record<string, string>>; body?: unknown; retryAfterMs?: number}>;
export interface OutboxStore {
  list(): Promise<OutboxEntry[]>;
  put(entry: OutboxEntry): Promise<void>;
  delete(id: string): Promise<void>;
}
export type OutboxOptions = Readonly<{
  store: OutboxStore;
  /** The account and profile whose token is in use right now, if any. */
  scope: () => OutboxScope | undefined;
  /** Sends one entry with that profile's token and its id as `Idempotency-Key`. Rejects when nothing answered. */
  send: (entry: OutboxEntry, signal: AbortSignal) => Promise<OutboxAnswer>;
  /** An edit that will never be saved: the server refused it, or it is older than 30 days. Called once per edit. */
  onDropped: (entry: OutboxEntry, why: 'refused' | 'expired', answer?: OutboxAnswer) => void;
  scheduler?: Scheduler;
  wallNow?: () => number;
  random?: () => number;
}>;

export const OUTBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const BACKOFF = {baseMs: 2000, maxMs: 5 * 60 * 1000};
const STORE_RETRY_MS = 30_000;

/** The edit is saved on this device and will be sent when the server can be reached. Not a failure. */
export class OutboxWaiting extends Error {
  readonly code = 'sync_pending';
  constructor() { super('Saved on this device. It will sync when your server can be reached.'); this.name = 'OutboxWaiting'; }
}

const storeFailed = (cause: unknown) => Object.assign(new Error('This device could not keep the change.', {cause}), {code: 'outbox_store_failed'});
type Caller = {promise: Promise<OutboxAnswer>; resolve: (answer: OutboxAnswer) => void; reject: (error: unknown) => void; cleanup?: () => void};
export const sameOutboxScope = (a: OutboxScope, b: OutboxScope) =>
  a.serverId === b.serverId && a.authority === b.authority && a.accountId === b.accountId && a.profileId === b.profileId;
/** An answer settles an entry when it is a 2xx, or a 4xx that is about the write itself. Anything else (5xx, a redirect,
 * 429, 408, an ended sign-in) says nothing about the write, and the entry is kept. */
const settles = (status: number) => status >= 200 && status < 300 || status >= 400 && status < 500 && ![401, 408, 429].includes(status);
/** What an entry changes: the item, list or other thing its path names (`/v1/items/{id}`, `/v1/playlists/{id}`). */
const targetOf = (entry: OutboxEntry) => entry.path.split('?')[0]!.split('/').slice(0, 4).join('/');
const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const hasConditionalHeader = (headers?: Readonly<Record<string, string>>) =>
  !!headers && Object.keys(headers).some(k => {const low = k.toLowerCase(); return low === 'if-match' || low === 'if-unmodified-since';});
/** Whether `newer` completely supersedes `older` so the older queued state write can be coalesced away. */
function supersedes(older: OutboxEntry, newer: OutboxEntry): boolean {
  if (!sameOutboxScope(older.scope, newer.scope)) return false;
  if (older.method !== newer.method || older.path !== newer.path) return false;
  if (hasConditionalHeader(older.headers) || hasConditionalHeader(newer.headers)) return false;
  const kind = outboxKind(older.path, older.method);
  if (older.method === 'PUT' && kind === 'personal') {
    if (!plainObject(older.body) || !plainObject(newer.body)) return older.body === newer.body;
    const effectiveAt = (entry: OutboxEntry) => {
      const ago = plainObject(entry.body) && typeof entry.body.madeAgoMs === 'number' && Number.isFinite(entry.body.madeAgoMs) && entry.body.madeAgoMs > 0 ? entry.body.madeAgoMs : 0;
      return entry.createdAt - ago;
    };
    if (effectiveAt(newer) < effectiveAt(older)) return false;
    const oldKeys = Object.keys(older.body).filter(k => k !== 'madeAgoMs');
    return oldKeys.length > 0 && oldKeys.every(k => Object.prototype.hasOwnProperty.call(newer.body, k));
  }
  if (older.method === 'PATCH' && kind === 'settings') {
    if (!plainObject(older.body) || !plainObject(newer.body)) return false;
    if (older.body.scope !== newer.body.scope || older.body.deviceClass !== newer.body.deviceClass) return false;
    const oldValues = older.body.values, newValues = newer.body.values;
    if (!plainObject(oldValues) || !plainObject(newValues)) return false;
    const oldKeys = Object.keys(oldValues);
    return oldKeys.length > 0 && oldKeys.every(k => Object.prototype.hasOwnProperty.call(newValues, k));
  }
  if (older.method === 'POST' && kind === 'personal' && older.path.split('?')[0] === stateBatchPath) {
    if (!plainObject(older.body) || !plainObject(newer.body)) return false;
    const oldItems = older.body.items, newItems = newer.body.items;
    const oldPlays = older.body.plays, newPlays = newer.body.plays;
    if (!Array.isArray(oldItems) || oldItems.length !== 0 || !Array.isArray(newItems) || newItems.length !== 0) return false;
    if (!Array.isArray(oldPlays) || oldPlays.length !== 1 || !Array.isArray(newPlays) || newPlays.length !== 1) return false;
    const op = oldPlays[0], np = newPlays[0];
    if (!plainObject(op) || !plainObject(np) || typeof op.playId !== 'string' || op.playId !== np.playId || op.itemId !== np.itemId) return false;
    const playEffectiveAt = (entry: OutboxEntry, row: Record<string, unknown>) => {
      const ago = typeof row.madeAgoMs === 'number' && Number.isFinite(row.madeAgoMs) && row.madeAgoMs > 0 ? row.madeAgoMs : 0;
      return entry.createdAt - ago;
    };
    return playEffectiveAt(newer, np) >= playEffectiveAt(older, op);
  }
  return false;
}

export class Outbox {
  private entries: OutboxEntry[] = [];
  private callers = new Map<string, Caller>();
  private order = new Map<string, number>();
  private seq = 0;
  private pendingAdds: Array<{id: string; target: string; seq: number}> = [];
  private listeners = new Set<() => void>();
  private loaded?: Promise<void>;
  private running = false;
  private stopped = false;
  private timer: unknown;
  private retryAt = 0;
  private serverAskedToWait = false;
  /** Entries the server failed on (5xx), and when each is tried again. Kept in memory: after a restart each is simply tried once more. */
  private failed = new Map<string, number>();
  private inFlight?: AbortController;
  private inFlightId?: string;
  private readonly clock: Scheduler;
  private readonly options: OutboxOptions;

  constructor(options: OutboxOptions) { this.options = options; this.clock = options.scheduler ?? systemScheduler; }

  private compare(a: OutboxEntry, b: OutboxEntry): number {
    return (a.createdAt - b.createdAt) || ((this.order.get(a.id) ?? 0) - (this.order.get(b.id) ?? 0));
  }

  private insertSorted(entry: OutboxEntry): void {
    this.entries.push(entry);
    this.entries.sort((a, b) => this.compare(a, b));
  }

  /** Reads what an earlier run of the app left waiting. */
  start(): Promise<void> {
    this.loaded ??= this.options.store.list().then(saved => {
      this.entries = saved.sort((a, b) => a.createdAt - b.createdAt);
      for (const entry of this.entries) if (!this.order.has(entry.id)) this.order.set(entry.id, ++this.seq);
      this.changed();
      this.wake();
    }, error => { this.loaded = undefined; throw storeFailed(error); });
    return this.loaded;
  }

  /**
   * Keeps the write and sends it. Resolves with the server's first answer, a refusal included: the
   * caller reads it like any answer. Rejects with `OutboxWaiting` when nothing answered: the write
   * is kept and this outbox now owns it. Rejects with code `outbox_store_failed` when it could not be kept.
   * A caller that gives up (`signal`) hears nothing more; a later refusal is then reported by `onDropped`.
   */
  async add(write: OutboxWrite, signal?: AbortSignal): Promise<OutboxAnswer> {
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), {name: 'AbortError'});
    await this.start();
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), {name: 'AbortError'});
    const first = this.callers.get(write.id);
    if (first) return first.promise; // a second tap while the first is still on its way
    if (this.entries.some(entry => entry.id === write.id) || this.pendingAdds.some(p => p.id === write.id)) { this.wake(); throw new OutboxWaiting(); }
    const scope = this.options.scope();
    if (this.stopped || !scope) throw Object.assign(new Error('Sign in to save this change.'), {code: 'signed_out'});
    const entry: OutboxEntry = {...write, scope, createdAt: this.wallNow(), attempts: 0};
    const seq = ++this.seq;
    this.order.set(entry.id, seq);
    const pendingAdd = {id: entry.id, target: targetOf(entry), seq};
    this.pendingAdds.push(pendingAdd);
    const clearPendingAdd = () => {
      const idx = this.pendingAdds.indexOf(pendingAdd);
      if (idx >= 0) this.pendingAdds.splice(idx, 1);
    };
    let resolve!: Caller['resolve'], reject!: Caller['reject'];
    const promise = new Promise<OutboxAnswer>((yes, no) => { resolve = yes; reject = no; });
    const caller: Caller = {promise, resolve, reject};
    this.callers.set(entry.id, caller);
    if (signal) {
      const onAbort = () => {
        if (this.callers.get(entry.id) === caller) this.callers.delete(entry.id);
        reject(signal.reason ?? Object.assign(new Error('Aborted'), {name: 'AbortError'}));
      };
      caller.cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, {once: true});
    }
    this.options.store.put(entry).then(async () => {
      // If a newer queued entry already supersedes this write and its caller aborted while
      // store.put was in flight, remove this stale copy instead of inserting it out of order.
      if (!this.callers.has(entry.id) && this.entries.some(existing => this.compare(entry, existing) <= 0 && supersedes(entry, existing))) {
        this.order.delete(entry.id);
        try { await this.options.store.delete(entry.id); } catch { /* best-effort cleanup */ }
        clearPendingAdd();
        if (this.stopped) this.tellWaiting(); else this.wake();
        return;
      }
      // Coalesce superseded queued state writes for the same item/field so repeated offline
      // toggles never bloat the single-blob store. The new entry is persisted first so a crash
      // never loses the latest state. Insert this entry and remove obsolete entries synchronously
      // in causal order BEFORE awaiting store.delete so concurrent add() calls see it and never
      // reorder older writes behind newer ones.
      const obsolete = this.entries.filter(existing =>
        existing.id !== this.inFlightId && !this.callers.has(existing.id)
        && this.compare(existing, entry) <= 0 && supersedes(existing, entry));
      for (const old of obsolete) {
        this.entries = this.entries.filter(each => each.id !== old.id);
        this.failed.delete(old.id);
      }
      this.insertSorted(entry);
      this.changed();
      for (const old of obsolete) {
        try {
          await this.options.store.delete(old.id);
          this.order.delete(old.id);
        } catch {
          if (!this.entries.some(each => each.id === old.id)) {
            this.insertSorted(old);
            this.changed();
          }
        }
      }
      clearPendingAdd();
      if (this.stopped) this.tellWaiting(); else this.wake();
    }, error => {
      clearPendingAdd();
      this.order.delete(entry.id);
      const waiting = this.callers.get(entry.id);
      if (waiting === caller) this.callers.delete(entry.id);
      caller.cleanup?.();
      reject(storeFailed(error));
      if (!this.stopped) this.wake();
    });
    return promise;
  }

  /** Try now: a new entry, a sign-in, or the network coming back. A wait the server asked for is kept;
   * an entry's own wait after a 5xx is not, since it only spaces out retries while nothing has changed. */
  wake(): void {
    if (!this.serverAskedToWait) this.retryAt = 0;
    this.failed.clear();
    void this.pump();
  }

  /** How many of this profile's edits are waiting to sync. A screen subscribes to hear the number change. */
  readonly waiting = (): number => {
    const scope = this.options.scope();
    return scope ? this.entries.filter(entry => sameOutboxScope(entry.scope, scope)).length : 0;
  };
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  dispose(): void {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    this.inFlight?.abort();
    this.tellWaiting();
    this.listeners.clear();
  }

  private wallNow() { return (this.options.wallNow ?? Date.now)(); }
  private changed() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* a screen never stops the queue */ } } }
  /** Whoever still waits for an answer hears that the edit is kept and will be sent later. */
  private tellWaiting() {
    for (const entry of this.entries) {
      if (!this.stopped && this.pendingAdds.some(p => p.target === targetOf(entry))) continue;
      const caller = this.callers.get(entry.id); this.callers.delete(entry.id); caller?.cleanup?.(); caller?.reject(new OutboxWaiting());
    }
  }
  private retryIn(ms: number) { this.retryAt = this.clock.now() + ms; }

  /** Sends this profile's entries in the order they were made, one at a time, until none is left or all that are left have to wait. */
  private async pump(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    this.clock.clearTimeout(this.timer);
    try {
      while (!this.stopped) {
        const old = this.entries.find(entry => this.wallNow() - entry.createdAt > OUTBOX_MAX_AGE_MS && !this.callers.has(entry.id));
        if (old) { await this.finish(old); continue; }
        const scope = this.options.scope();
        const mine = scope ? this.entries.filter(candidate => sameOutboxScope(candidate.scope, scope)) : [];
        if (!mine.length) break; // idle: nothing to send for the profile signed in
        const now = this.clock.now(), held = new Set<string>(this.pendingAdds.map(p => p.target));
        let entry: OutboxEntry | undefined, wait = this.retryAt - now;
        if (wait <= 0) {
          // The first entry that is not waiting after a 5xx, nor an edit to the same thing as an earlier one that is.
          wait = Infinity;
          for (const candidate of mine) {
            const target = targetOf(candidate), until = this.failed.get(candidate.id) ?? 0;
            if (held.has(target)) continue;
            if (until <= now) { entry = candidate; break; }
            held.add(target);
            wait = Math.min(wait, until - now);
          }
        }
        if (!entry) { if (Number.isFinite(wait)) this.timer = this.clock.setTimeout(() => { void this.pump(); }, wait); break; }
        const answer = await this.send(entry);
        if (this.stopped) break;
        if (answer && settles(answer.status)) { this.serverAskedToWait = false; await this.finish(entry, answer); continue; }
        const again = {...entry, attempts: entry.attempts + 1};
        this.serverAskedToWait = !!answer?.retryAfterMs;
        const delay = nextDelay(BACKOFF, again.attempts, {retryAfterMs: answer?.retryAfterMs}, this.options.random);
        // A 5xx is the server failing on this write, so only this entry waits. Anything else (no answer, a wait
        // the server asked for, an ended sign-in) would meet every entry, so they all wait.
        if (answer && answer.status >= 500 && !answer.retryAfterMs) this.failed.set(entry.id, this.clock.now() + delay);
        else this.retryIn(delay);
        if (!this.entries.includes(entry)) continue;
        this.entries = this.entries.map(each => each === entry ? again : each);
        await this.options.store.put(again);
      }
    } catch {
      // The device's storage failed. Nothing was lost: what is kept is tried again shortly.
      this.retryIn(STORE_RETRY_MS);
      this.timer = this.clock.setTimeout(() => { void this.pump(); }, STORE_RETRY_MS);
    } finally { this.running = false; }
    this.tellWaiting();
  }

  private async send(entry: OutboxEntry): Promise<OutboxAnswer | undefined> {
    const abort = this.inFlight = new AbortController();
    this.inFlightId = entry.id;
    try { return await this.options.send(entry, abort.signal); } catch { return undefined; } finally { this.inFlight = undefined; this.inFlightId = undefined; }
  }

  /** An entry's end: saved, refused, or too old (no answer). It leaves the store first, so it is never sent or reported again. */
  private async finish(entry: OutboxEntry, answer?: OutboxAnswer): Promise<void> {
    await this.options.store.delete(entry.id);
    this.entries = this.entries.filter(each => each.id !== entry.id);
    this.failed.delete(entry.id);
    this.order.delete(entry.id);
    const caller = this.callers.get(entry.id);
    this.callers.delete(entry.id);
    caller?.cleanup?.();
    if (caller && answer) caller.resolve(answer);
    else if (!answer || answer.status >= 400) { try { this.options.onDropped(entry, answer ? 'refused' : 'expired', answer); } catch { /* the shell's notice never stops the queue */ } }
    this.changed();
  }
}
