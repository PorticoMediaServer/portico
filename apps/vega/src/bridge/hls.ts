import {MediaSource, type SourceBuffer, type VideoPlayer} from '@amazon-devices/react-native-w3cmedia';
import {debugConsole, trace} from '../debug';
import {utf8Exceeds} from './encoding';
import {mp4Codecs} from './mp4-codecs';
import {checkResponse, onCredentialExposure, originOf, requestCredentials} from './credential-boundary';
import {detachXhr, markXhrAborted, safeAbortXhr} from './xhr';
import {isVideoCodec, liveStart, numberAt, parseMaster, parseMedia, segmentAtDate, segmentNumbered, type Playlist, type Rendition, type Segment} from './hls-playlist';

export type {Rendition};

/**
 * Plays the server's HLS through media source extensions: the app fetches the playlists and the
 * segments, and hands the bytes to the media element. On Vega this is the only way to play from a
 * server reached over plain HTTP (the element refuses to open such an address itself), and the
 * only way to play HLS at all (the element has no HLS client).
 *
 * It reads what the Portico server writes (`hls-playlist.ts`), in two ways:
 *
 * - **A title.** Positions are seconds from the start of the playlist. The segments are given to
 *   the element with the timestamps they carry, which do not start at zero: `offset` is the
 *   difference, found from the first segment.
 * - **A live channel** (`originMs` given). The playlist slides and a change of programme restarts
 *   the segments' own clock, so nothing can be read from their timestamps. Each segment is asked
 *   to follow the one before it wherever its own clock says it belongs (the source buffer's
 *   `sequence` mode), where each one really landed is read back from the buffer, and a position
 *   is the moment of broadcast the playlist gives for that segment, counted from the channel's
 *   origin. Where the device does not place segments in sequence, a change of programme lands
 *   somewhere else in the element's time and playback is carried across to it.
 *
 * Because every byte passes through here, this is also where the connection is measured for
 * Automatic quality: how fast the segments came while they were being fetched one after another.
 */

/**
 * Why a stream stopped. `status` is the server's answer when it gave one (400 to 599). `network`
 * is true when it gave none, or gave one that waiting may change. `refused` is set when the
 * media element would not take the stream at all (`unsupported`) or its bytes (`decode`).
 */
export class SourceError extends Error {
  constructor(
    readonly network: boolean,
    detail: string,
    readonly status = 0,
    readonly refused: '' | 'unsupported' | 'decode' = '',
    readonly budget = false,
    readonly httpCode = '',
  ) { super(detail); }
}

/** The element had no memory for the bytes. That says nothing about the codec, so it is a budget refusal. */
class BufferFull extends SourceError {
  constructor(detail: string) { super(false, detail, 0, 'unsupported', true); }
}

/** Only a refused rendition playlist (422) requests the contract's default fallback. */
export class AudioRenditionUnavailable extends SourceError {}
export type AudioSelectionOwner = Readonly<{current: () => boolean; sourceCurrent: () => boolean; willMutate: () => void}>;
export type AudioSelection = Readonly<{done: Promise<void>; cancel: () => void}>;
type AudioOperation = {owner: AudioSelectionOwner; controller: AbortController; baseGeneration: number; commitGeneration?: number;
  cancelled: boolean; completed: boolean; mutated: boolean; writing: boolean; clock?: () => boolean; current: () => boolean};

const AHEAD_S = 30, BEHIND_S = 30, RELOAD_MS = 4000, IDLE_MS = 400;
/** Played media kept behind the playhead when room is needed for what comes next. */
const PRESSURE_BEHIND_S = 3;
/** With less than this ahead and still no room, only clearing the whole buffer can help. */
const LAST_RESORT_AHEAD_S = 1;
/** A segment expected not to fit is not downloaded until this little is left ahead. */
const ESTIMATE_RESERVE_S = 6;
/**
 * `SourceBuffer.remove` also drops the frames that depend on what it removed, up to the next
 * keyframe. A removal close to the playhead therefore stops this far short of a segment's end, so
 * that the keyframe it runs on to is the next segment's first one and never a later one.
 */
const REMOVE_EDGE_S = 0.25;
/**
 * A hole in a title's timeline: the encoder's segments do not always meet (a dropped frame, or a
 * track that starts a little late), and the element stops at the first instant one track lacks.
 * Playback is carried over a hole no longer than this. A longer one is missing film, which is
 * never skipped in silence: the stall watchdog in `playback.ts` speaks for it.
 */
export const MAX_GAP_S = 2;
/** The hardware decoders stop up to this far short of the media's end. */
const GAP_EDGE_S = 0.5;
/** How long the clock has to stand still before a hole is what stopped it, and how often the
 * element is sent over the same one before that is left to the watchdog. */
const GAP_STILL_MS = 300, GAP_TRIES = 3;
/** The step that starts a stopped decoder again. */
const NUDGE_S = 0.1;
/** With this much ahead a stop is not for want of media: a whole segment while more is still to
 * come (the element holds back when it has only just run dry), less once all of it is in hand. */
const STALL_AHEAD_S = 3, LAST_AHEAD_S = 1;
/** A failed playlist reload is tried again this often, while more than the reserve is buffered. */
const RELOAD_RETRY_MS = 1000, RELOAD_RESERVE_S = 3;
/**
 * Rapid FF/REW seek-burst coalescing parameters: consecutive seeks within `SEEK_BURST_WINDOW_MS`
 * abort in-flight fetches immediately and wait `SEEK_COALESCE_MS` before flushing SourceBuffers
 * and pumping new segments so multi-MB appends cannot starve Vega's JSReactThread watchdog.
 */
export const SEEK_BURST_WINDOW_MS = 400;
export const SEEK_COALESCE_MS = 180;
/** Buffers at or above this byte size yield a macrotask turn before native `appendBuffer`. */
const LARGE_APPEND_BYTES = 256 * 1024;
const ERROR_BODY_LIMIT = 16 * 1024;

/**
 * Extracts a server error code (e.g. `stream_replaced`) from a non-2xx HTTP response body,
 * supporting both text responses and ArrayBuffer segment responses while tolerating non-JSON
 * or oversized bodies cleanly.
 */
export function parseHttpErrorCode(body: unknown): string {
  let text = '';
  if (typeof body === 'string') {
    if (!body || body.length > ERROR_BODY_LIMIT) return '';
    text = body;
  } else if (body instanceof ArrayBuffer) {
    if (body.byteLength === 0 || body.byteLength > ERROR_BODY_LIMIT) return '';
    const bytes = new Uint8Array(body);
    try {
      if (typeof TextDecoder === 'function') text = new TextDecoder('utf-8').decode(bytes);
      else {
        let out = '';
        for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
        text = out;
      }
    } catch { return ''; }
  } else {
    return '';
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return '';
  try {
    const parsed = JSON.parse(trimmed) as {code?: unknown; error?: unknown} | null;
    if (!parsed || typeof parsed !== 'object') return '';
    const nested = parsed.error && typeof parsed.error === 'object' ? (parsed.error as {code?: unknown}).code : undefined;
    const raw = typeof nested === 'string' ? nested : typeof parsed.code === 'string' ? parsed.code : '';
    const code = raw.trim();
    return code.length > 0 && code.length <= 64 ? code : '';
  } catch {
    return '';
  }
}
/**
 * Upper bound (in seconds) passed to native `SourceBuffer.remove(start, end)`.
 * Vega's `W3CMediaTurboModule.sourceBuffer_Remove` converts seconds into native `int64_t`
 * microsecond/nanosecond timestamps; passing `Number.MAX_SAFE_INTEGER` (`9e15` s) overflows
 * native arithmetic and throws a TurboModule exception. `1e9` s (~31.7 years) stays safely
 * inside `int64_t` nanoseconds (`1e18 < 9.22e18`) while clearing every real stream.
 */
export const MAX_NATIVE_REMOVE_SECONDS = 1_000_000_000;

/** Resolves a finite native upper bound for `SourceBuffer.remove` without overflowing native timestamps. */
export function finiteRemoveEnd(
  requestedTo: number,
  duration: number,
  spans: readonly (readonly [number, number])[],
  lastTrackEnd = 0,
): number {
  if (requestedTo !== Number.MAX_SAFE_INTEGER) {
    return Math.min(requestedTo, MAX_NATIVE_REMOVE_SECONDS);
  }
  let bound = 0;
  if (Number.isFinite(duration) && duration > 0) bound = Math.max(bound, duration + 1);
  for (const [, end] of spans) {
    if (Number.isFinite(end) && end > bound) bound = end + 1;
  }
  if (Number.isFinite(lastTrackEnd) && lastTrackEnd > bound) bound = lastTrackEnd + 1;
  return bound > 0 ? Math.min(bound, MAX_NATIVE_REMOVE_SECONDS) : MAX_NATIVE_REMOVE_SECONDS;
}
/** The server answers 503 while it is still writing a segment. */
const PREPARING_TRIES = 30, PREPARING_MS = 1000, SEGMENT_RETRY_MS = 250;
/** A measurement of the connection is said only while it is fresh, and only from a download big
 * enough to say something. */
const FRESH_MS = 15000, MEASURED_BYTES = 65536;
const MEDIA_BUDGET = 128 * 1024 * 1024;
/** Maximum placed-segment ledger entries per buffer/generation before coalescing the oldest pair. */
const MAX_PLACED_ENTRIES = 128;
/** Hardware decoders on Vega/MSE can stall ~0.1-0.25s before buffered.end when no successor is appended. */
const COHORT_FRONTIER_STALL_S = 0.5, COHORT_FRONTIER_STALL_MS = 2000;

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  if (signal?.aborted) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, {once: true});
});

type Track = {kind: 'video' | 'audio'; mime: string; url: string; playlist: Playlist; buffer: SourceBuffer; /** The number of the segment to fetch next. */ next: number; loaded: number; bytesPerSecond?: number; deferred?: {number: number; bytes: number}};
/** A segment in the element's own time: where it landed in the buffer. */
type Placed = {number: number; start: number; end: number; dateMs?: number};
type Arrival = {dateMs: number; resolve(elementTime: number): void; reject(error: Error): void};
/** Unknown placement is retained conservatively until the whole track is removed; placed segments carry their observed buffered upper bound. */
type RetainedSegment = {buffer: SourceBuffer; generation: number; bytes: number; kind: 'media' | 'init' | 'staging'; sealed?: boolean; end?: number};
/** A sealed whole-buffer cohort: no per-segment placement is inferred. */
type RetainedCohort = {track: Track; buffer: SourceBuffer; generation: number; entries: readonly RetainedSegment[];
  dependencies: readonly RetainedSegment[]; ranges: readonly (readonly [number, number])[]; frontier: number;
  stalledAt?: {time: number; since: number}};

export class HlsSource {
  private readonly source = new MediaSource();
  private tracks: Track[] = [];
  private renditions: Rendition[] = [];
  private generation = 0;
  private generationController = new AbortController();
  private closed = false;
  private requests = new Set<XMLHttpRequest>();
  private readonly pending = new Set<() => void>();
  /** A response keeps its reservation until its owner appends or discards it. */
  private mediaBusy = false;
  private readonly mediaWaiters: Array<{grant(): void; cancel(): void}> = [];
  private readonly retained = new Set<RetainedSegment>();
  private readonly cohorts = new Map<SourceBuffer, RetainedCohort>();
  private cohortRemoving?: RetainedCohort;
  private cohortControl = 0;
  /** Bytes of media the element is trusted to hold: the budget, or less once it has refused some. */
  private capacity = MEDIA_BUDGET;
  /** When the server last answered that it is still writing what was asked for. */
  private preparingAt = -Infinity;
  /** Since when the element's clock has stood at one place, and the hole it was last sent over. */
  private still?: Readonly<{at: number; since: number}>;
  private gap?: Readonly<{next: number; tries: number}>;

  private audioOperation?: AudioOperation;
  private audioDirty = false;
  private audioHold?: AudioOperation;
  private readonly pumpRuns = new Map<number, Promise<void | 'held'>>();
  private readonly pumpControllers = new Map<number, AbortController>();
  /** Where playback is headed while a seek is being asked for. */
  private target: number | undefined;
  private lastSeekAt = -Infinity;
  private seekTimer?: ReturnType<typeof setTimeout>;
  /**
   * A title: how far the element's clock runs ahead of the playlist's. The server's segments do
   * not start at zero (its packager starts them a second in), and a media source keeps the
   * timestamps it is given; a player with its own HLS client hides this. Positions given to and
   * by this class are the playlist's; `elementTime` and `position` convert.
   */
  private offset = 0;
  /** A live channel: the segments in the buffer, oldest first, and a seek waiting for its segment. */
  private placed: Placed[] = [];
  private arrival: Arrival | undefined;
  private begin = NaN;
  private samples: {bytes: number; ms: number; at: number}[] = [];

  /** `originMs`: the channel's origin (milliseconds since 1970) for a live channel; absent for a title.
   * `now`: the clock the connection is measured against, in milliseconds. */
  private readonly stopExposure: () => void;
  constructor(private readonly player: VideoPlayer, private readonly url: string, private readonly failed: (error: SourceError) => void, private readonly originMs?: number, private readonly now: () => number = Date.now) {
    this.stopExposure = onCredentialExposure(({origin, origins = [origin]}) => {
      if (!this.closed && origins.includes(originOf(this.url))) { this.close(); this.failed(new SourceError(false, 'media credential exposed')); }
    });
  }

  /** Retire requests and reservation waits owned by the old feed before starting its successor. */
  private nextGeneration(): number {
    this.cohortControl++;
    this.generationController.abort();
    for (const controller of this.pumpControllers.values()) controller.abort();
    for (const track of this.tracks) track.deferred = undefined;
    // Retire only the plan. Its charges remain until an owned removal proves absence.
    this.cohorts.clear();
    this.generationController = new AbortController();
    return ++this.generation;
  }

  private get live(): boolean { return this.originMs !== undefined; }

  /** The element's clock for a position in a title. */
  elementTime(position: number): number { return position + this.offset; }

  /** Where playback is: seconds into the title, or on the channel's timeline. NaN while a
   * channel's place is not known yet. */
  position(): number {
    const now = Number(this.player.currentTime);
    if (!this.live) return Math.max(0, now - this.offset);
    const at = this.placedAt(now);
    if (!at || at.dateMs === undefined) return NaN;
    return (at.dateMs + Math.max(0, Math.min(at.end, now) - at.start) * 1000 - this.originMs!) / 1000;
  }

  /** A channel: the element's time to begin at once the stream is open. NaN for a title. */
  beginning(): number { return this.begin; }

  /** Which of `audio()` is playing, or -1. */
  audioIndex(): number {
    const track = this.tracks.find(candidate => candidate.kind === 'audio');
    if (this.closed || !track || this.audioDirty || !this.spans(track.buffer).some(([start, end]) => start <= Number(this.player.currentTime) && end > Number(this.player.currentTime))) return -1;
    return this.renditions.findIndex(rendition => rendition.url === track.url);
  }

  /** Whether the stream has a picture (known once it is open). */
  hasPicture(): boolean { return this.tracks.some(track => track.kind === 'video'); }

  /** The audio renditions the server offers, in its order (empty when audio is with the video). */
  audio(): readonly Rendition[] { return this.renditions; }

  /**
   * What the downloads of the last few seconds say of the connection, in kilobits a second, or
   * undefined when nothing fresh was measured (a full buffer downloads nothing, and an old figure
   * says nothing about the connection now).
   */
  throughputKbps(): number | undefined {
    if (!this.samples.length) return undefined;
    const now = this.now();
    this.samples = this.samples.filter(sample => now - sample.at <= FRESH_MS);
    if (!this.samples.length) return undefined;
    const bytes = this.samples.reduce((sum, sample) => sum + sample.bytes, 0), ms = this.samples.reduce((sum, sample) => sum + sample.ms, 0);
    if (!bytes || !ms) return undefined;
    return Math.max(1, Math.min(1000000, Math.round((bytes * 8) / ms)));
  }

  /** When the server last said it is still preparing media (on this source's clock), or -Infinity. */
  lastPreparingAt(): number { return this.preparingAt; }

  /** Measured compressed rate across active tracks constrains the speculative window. */
  private aheadTarget(): number {
    const rate = this.tracks.reduce((sum, track) => sum + (track.bytesPerSecond ?? 0), 0);
    return rate > 0 ? Math.min(AHEAD_S, this.capacity / rate) : AHEAD_S;
  }

  private measureSegment(track: Track, bytes: number, duration: number): void {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(bytes) || bytes <= 0) return;
    // Keep the observed high watermark so a short cheap segment cannot immediately reopen a
    // speculative window after a large one. Actual retained-byte accounting remains authoritative.
    track.bytesPerSecond = Math.max(track.bytesPerSecond ?? 0, bytes / duration);
  }

  private retainedBytes(): number {
    let total = 0;
    for (const entry of this.retained) total += entry.bytes;
    return total;
  }

  /** A required segment cannot wait for an unknown interval to become safely evictable. */
  private charge(buffer: SourceBuffer, generation: number, bytes: number, kind: RetainedSegment['kind'], distinct = false): RetainedSegment {
    if (bytes > MEDIA_BUDGET || this.retainedBytes() + bytes > MEDIA_BUDGET) {
      throw new SourceError(false, 'media working set too large', 0, 'unsupported', true);
    }
    // Unknown-placement media can only be retired as a whole-buffer group. Coalesce it by
    // original buffer and generation so many tiny segments cannot grow an unbounded ledger.
    const existing = !distinct && kind === 'media' && bytes > 0
      ? [...this.retained].find(entry => entry.kind === kind && entry.buffer === buffer && entry.generation === generation && !entry.sealed && entry.end === undefined)
      : undefined;
    if (existing) { existing.bytes += bytes; return existing; }
    const entry: RetainedSegment = {buffer, generation, bytes, kind};
    if (bytes > 0) this.retained.add(entry);
    if (distinct && kind === 'media') {
      const placed = [...this.retained].filter(candidate => candidate.kind === 'media' && candidate.buffer === buffer && candidate.generation === generation && !candidate.sealed && candidate.end !== undefined);
      if (placed.length > MAX_PLACED_ENTRIES) {
        placed.sort((a, b) => a.end! - b.end!);
        const oldest = placed[0]!, next = placed[1]!;
        next.bytes += oldest.bytes;
        next.end = Math.max(oldest.end!, next.end!);
        this.retained.delete(oldest);
      }
    }
    return entry;
  }

  /** Refund unsealed placed media segments proven absent from the native buffer's leading range.
   * The buffer itself is the proof, so media an earlier generation appended (a seek that stayed
   * inside the buffer keeps it) is refunded like any other. */
  private refundEvictedPrefix(buffer: SourceBuffer, generation: number, captured?: readonly RetainedSegment[], removedTo?: number): void {
    if (this.closed || generation !== this.generation || this.cohorts.has(buffer)) return;
    let ranges: [number, number][];
    try { ranges = this.cohortRanges(buffer); } catch { return; }
    const candidates = captured ?? this.placedEntries(buffer);
    if (!candidates.length) return;
    if (ranges.length === 0) {
      if (removedTo === undefined) return;
      for (const entry of candidates) {
        if (!entry.sealed && entry.end !== undefined && entry.end <= removedTo) this.retained.delete(entry);
      }
      return;
    }
    const minStart = ranges[0]![0];
    for (const entry of candidates) {
      if (!entry.sealed && entry.end !== undefined && entry.end <= minStart + REMOVE_EDGE_S + 0.05) this.retained.delete(entry);
    }
  }

  private placedEntries(buffer: SourceBuffer): RetainedSegment[] {
    return [...this.retained].filter(entry => entry.kind === 'media' && entry.buffer === buffer && !entry.sealed && entry.end !== undefined);
  }

  private hasEvictableBehind(buffer: SourceBuffer, trimTo: number): boolean {
    if (!(trimTo > 0)) return false;
    if (this.placedEntries(buffer).some(entry => entry.end! <= trimTo)) return true;
    const first = this.spans(buffer)[0];
    return !!first && first[0] < trimTo - 6;
  }

  /** Gives back what was played more than `behindSeconds` ago. */
  private async evictPlayedPrefix(generation: number, behindSeconds = BEHIND_S): Promise<void> {
    // A channel's routine trim runs in the pump, by the order its segments landed in.
    if (this.live) { if (behindSeconds < BEHIND_S) await this.trim(generation, behindSeconds); return; }
    const position = this.target ?? this.position();
    if (!Number.isFinite(position) || position <= behindSeconds) return;
    const trimTo = position - behindSeconds + this.offset;
    for (const track of [...this.tracks]) {
      this.assertCurrent(generation);
      if (this.audioHold) return;
      if (this.cohorts.has(track.buffer)) continue;
      this.refundEvictedPrefix(track.buffer, generation);
      if (behindSeconds >= BEHIND_S) {
        if (this.hasEvictableBehind(track.buffer, trimTo)) await this.remove(track.buffer, 0, trimTo, generation);
        continue;
      }
      // Close to the playhead only whole segments go (see REMOVE_EDGE_S).
      const boundary = Math.max(0, ...this.placedEntries(track.buffer).map(entry => entry.end!).filter(end => end <= trimTo));
      if (boundary > REMOVE_EDGE_S) await this.remove(track.buffer, 0, boundary - REMOVE_EDGE_S, generation);
    }
  }

  private fits(bytes: number): boolean { return this.retainedBytes() + bytes <= this.capacity; }

  /** Gives back played media until `bytes` more fit, first beyond the usual distance behind the
   * playhead, then up to a few seconds from it. */
  private async makeRoom(bytes: number, generation: number): Promise<boolean> {
    for (const behind of [BEHIND_S, PRESSURE_BEHIND_S]) {
      if (this.fits(bytes)) return true;
      await this.evictPlayedPrefix(generation, behind);
      this.assertCurrent(generation);
    }
    return this.fits(bytes);
  }

  /**
   * Whether `bytes` more may be appended to `track` now. A segment that does not fit waits while
   * media is still ahead of the playhead: playing on is what frees room. Clearing the whole buffer
   * interrupts the picture, so it is kept for when the buffer is about to run dry anyway (segments
   * so large that two of them do not fit together).
   */
  private async admit(track: Track, bytes: number, generation: number): Promise<boolean> {
    if (await this.makeRoom(bytes, generation)) return !this.cohorts.has(track.buffer);
    if (this.aheadOf(track) > LAST_RESORT_AHEAD_S) return false;
    await this.sealCohorts(generation, track);
    await this.retirePlayedCohorts(generation);
    this.assertCurrent(generation);
    if (this.cohorts.has(track.buffer)) return false;
    if (this.fits(bytes)) return true;
    if (!this.coversCurrent(track)) throw new SourceError(false, 'media working set too large', 0, 'unsupported', true);
    return false;
  }

  /** Fresh native ranges prove a whole cohort's frontier, never an appended segment's interval. */
  private cohortRanges(buffer: SourceBuffer): [number, number][] {
    const ranges = buffer.buffered, length = ranges.length, result: [number, number][] = [];
    if (!Number.isSafeInteger(length) || length < 0 || buffer.updating) throw new SourceError(false, 'buffer clock unavailable');
    for (let index = 0; index < length; index++) {
      const from = ranges.start(index), to = ranges.end(index);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || (index && from < result[index - 1]![1])) throw new SourceError(false, 'buffer clock unavailable');
      result.push([from, to]);
    }
    return result;
  }

  /** Freeze bounded exact charge tokens before waiting for their original frontier. */
  private async sealCohorts(generation: number, only?: Track): Promise<void> {
    for (const track of only ? [only] : [...this.tracks]) {
      const buffer = track.buffer;
      if (this.cohorts.has(buffer)) continue;
      await this.free(buffer, this.generationController.signal);
      this.assertCurrent(generation);
      if (this.audioHold) return;
      const entries = [...this.retained].filter(entry => entry.buffer === track.buffer && entry.kind === 'media');
      if (!entries.length) continue;
      const control = this.cohortControl;
      const dependencies = [...this.retained].filter(entry => entry.buffer === buffer && entry.kind === 'init');
      const sizes = [...entries, ...dependencies].map(entry => entry.bytes);
      let ranges: [number, number][];
      try { ranges = this.cohortRanges(buffer); } catch { continue; }
      this.assertCurrent(generation);
      if (control !== this.cohortControl || this.audioHold || this.audioDirty || this.cohorts.has(buffer) ||
        !this.tracks.includes(track) || track.buffer !== buffer || !this.cohortContents(buffer, entries, dependencies) ||
        [...entries, ...dependencies].some((entry, index) => entry.bytes !== sizes[index])) continue;
      // An unreadable/empty/discontinuous placement supplies no automatic playback proof.
      // Its charges remain for a later exact selection/seek/source retirement.
      if (ranges.length !== 1) continue;
      for (const entry of entries) entry.sealed = true;
      this.cohorts.set(buffer, {track, buffer, generation, entries,
        dependencies, ranges, frontier: ranges[0]![1]});
    }
  }

  private cohortOwned(cohort: RetainedCohort): boolean {
    if (this.closed || this.generation !== cohort.generation || this.cohorts.get(cohort.buffer) !== cohort || this.audioHold || this.audioDirty ||
      this.target !== undefined || this.arrival || !this.tracks.includes(cohort.track) || cohort.track.buffer !== cohort.buffer) return false;
    return this.cohortContents(cohort.buffer, cohort.entries, cohort.dependencies);
  }

  private cohortContents(buffer: SourceBuffer, media: readonly RetainedSegment[], init: readonly RetainedSegment[]): boolean {
    const entries = [...this.retained].filter(entry => entry.buffer === buffer);
    return entries.every(entry => entry.kind === 'media' ? media.includes(entry) : entry.kind === 'init' && init.includes(entry)) &&
      media.every(entry => this.retained.has(entry)) && init.every(entry => this.retained.has(entry));
  }

  private cohortStalledAtFrontier(cohort: RetainedCohort, now: number): boolean {
    const remaining = cohort.frontier - now;
    if (this.player.paused || !(remaining > 0 && remaining <= COHORT_FRONTIER_STALL_S)) {
      cohort.stalledAt = undefined;
      return false;
    }
    const ts = this.now();
    if (!cohort.stalledAt || Math.abs(cohort.stalledAt.time - now) > 0.001) {
      cohort.stalledAt = {time: now, since: ts};
      return false;
    }
    return ts - cohort.stalledAt.since >= COHORT_FRONTIER_STALL_MS;
  }

  /** Only a fully exhausted original cohort may be cleared; no current/arrival media is evicted. */
  private cohortPlayed(cohort: RetainedCohort): boolean {
    const control = this.cohortControl;
    if (!this.cohortOwned(cohort)) return false;
    const now = Number(this.player.currentTime);
    if (!Number.isFinite(now)) return false;
    if (now < cohort.frontier && !this.cohortStalledAtFrontier(cohort, now)) return false;
    try {
      const ranges = this.cohortRanges(cohort.buffer);
      const matching = ranges.length === cohort.ranges.length && ranges.every(([from, to], index) => from === cohort.ranges[index]![0] && to === cohort.ranges[index]![1]);
      // All native getters have returned. The final proof is pure original state.
      return matching && control === this.cohortControl && this.cohortOwned(cohort);
    } catch { return false; }
  }

  private async retirePlayedCohorts(generation: number): Promise<void> {
    for (const cohort of [...this.cohorts.values()]) {
      this.assertCurrent(generation);
      if (!this.cohortPlayed(cohort)) continue;
      const beforeNow = Number(this.player.currentTime);
      const stalledBeforeFrontier = !this.player.paused && Number.isFinite(beforeNow) && beforeNow < cohort.frontier;
      this.cohortRemoving = cohort;
      try {
        await this.remove(cohort.buffer, 0, Number.MAX_SAFE_INTEGER, generation, undefined, cohort);
        this.assertCurrent(generation);
        if (this.cohorts.get(cohort.buffer) === cohort) this.cohorts.delete(cohort.buffer);
        // If retirement ran via frontier stall (playhead up to 0.5s before cohort.frontier),
        // advance past the retired frontier so refill does not leave a gap at the playhead.
        if (stalledBeforeFrontier) {
          const afterNow = Number(this.player.currentTime);
          if (Number.isFinite(afterNow) && afterNow < cohort.frontier) {
            try { this.player.currentTime = cohort.frontier + 0.05; } catch { /* ignore */ }
          }
        }
      } finally { if (this.cohortRemoving === cohort) this.cohortRemoving = undefined; }
    }
  }

  /** A sealed cohort may wait while current media can play toward its frontier.
   * Once required coverage is gone, an invalid original proof cannot be healed
   * by adopting native ranges or silently idling forever with frozen charges. */
  private waitForCohort(track: Track, generation: number): boolean {
    const buffer = track.buffer, cohort = this.cohorts.get(buffer), control = this.cohortControl;
    if (!cohort) return false;
    const original = () => !this.closed && this.generation === generation && this.cohortControl === control &&
      this.tracks.includes(track) && track.buffer === buffer && this.cohorts.get(buffer) === cohort && !this.audioHold && !this.audioDirty;
    let covered = false, failure: unknown;
    try {
      const at = this.target !== undefined && !this.live ? this.elementTime(this.target) : Number(this.player.currentTime);
      const ranges = this.cohortRanges(buffer);
      if (!Number.isFinite(at)) throw new SourceError(false, 'buffer clock unavailable');
      covered = ranges.some(([start, end]) => start <= at && end > at);
    } catch (error) { failure = error; }
    // Reentrant seek/selection/retirement owns its own disposition. No native
    // callback occurs after this final original-demand proof.
    if (!original()) return true;
    if (failure) throw failure;
    if (!covered) throw new SourceError(false, 'media working set cannot progress', 0, 'unsupported', true);
    return true;
  }

  /** Where the element is, or is being sent, on its own clock. */
  private demandedTime(): number {
    return this.target !== undefined && !this.live ? this.elementTime(this.target) : Number(this.player.currentTime);
  }

  /** Seconds `track` can play on from where playback is or is headed. */
  private aheadOf(track: Track): number {
    if (this.arrival) return 0;
    const at = this.demandedTime();
    const span = Number.isFinite(at) ? this.spans(track.buffer).find(([start, end]) => start <= at + 0.05 && end > at) : undefined;
    return span ? span[1] - at : 0;
  }

  private coversCurrent(track: Track): boolean {
    if (this.arrival) return false;
    const at = this.demandedTime();
    return Number.isFinite(at) && this.spans(track.buffer).some(([start, end]) => start <= at + 0.05 && end > at + 0.05);
  }

  /** Seconds of media held ahead of where playback is (minimum across all active tracks). */
  bufferedSeconds(): number {
    if (this.tracks.length === 0) return 0;
    const now = Number(this.player.currentTime);
    if (!Number.isFinite(now)) return 0;
    let lowest = Infinity;
    for (const track of this.tracks) {
      let trackAhead = 0;
      try {
        const ranges = track.buffer.buffered;
        for (let index = 0; index < ranges.length; index++) {
          if (ranges.start(index) <= now + 0.1 && ranges.end(index) > now) {
            trackAhead = Math.max(0, ranges.end(index) - now);
            break;
          }
        }
      } catch { /* not readable while updating */ }
      if (trackAhead < lowest) lowest = trackAhead;
    }
    return Number.isFinite(lowest) ? lowest : 0;
  }

  /** Reserve the full unknown response before creating its XHR. Each caller owns one wait. */
  private reserveMedia(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const remove = () => {
        const index = this.mediaWaiters.indexOf(waiter);
        if (index >= 0) this.mediaWaiters.splice(index, 1);
        this.pending.delete(cancel);
        signal?.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        if (settled) return;
        settled = true; remove();
        reject(new SourceError(false, this.closed ? 'closed' : 'superseded'));
      };
      const waiter = {cancel, grant: () => {
        if (settled) return;
        settled = true; remove(); this.mediaBusy = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true; this.mediaBusy = false;
          if (!this.closed) this.mediaWaiters[0]?.grant();
        });
      }};
      if (this.closed || signal?.aborted) { cancel(); return; }
      this.pending.add(cancel);
      signal?.addEventListener('abort', cancel, {once: true});
      if (this.mediaBusy) this.mediaWaiters.push(waiter); else waiter.grant();
    });
  }

  private async getMedia(url: string, signal?: AbortSignal): Promise<{data: ArrayBuffer; release(): void}> {
    const releaseReservation = await this.reserveMedia(signal);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseReservation();
    };
    try {
      if (this.closed || signal?.aborted) throw new SourceError(false, this.closed ? 'closed' : 'superseded');
      const data = await this.get(url, 'arraybuffer', signal);
      if (this.closed || signal?.aborted) throw new SourceError(false, this.closed ? 'closed' : 'superseded');
      return {data, release};
    } catch (error) { release(); throw error; }
  }

  /** One bounded in-place retry for transient segment network/5xx/timeout errors before ending playback. */
  private async fetchSegmentMedia(url: string, signal?: AbortSignal): Promise<{data: ArrayBuffer; release(): void}> {
    try {
      return await this.getMedia(url, signal);
    } catch (error) {
      if (!(error instanceof SourceError) || !error.network || this.closed || signal?.aborted) throw error;
      await wait(SEGMENT_RETRY_MS, signal);
      if (this.closed || signal?.aborted) throw new SourceError(false, this.closed ? 'closed' : 'superseded');
      return this.getMedia(url, signal);
    }
  }

  private get<T extends 'text' | 'arraybuffer'>(url: string, type: T, signal?: AbortSignal): Promise<T extends 'text' ? string : ArrayBuffer> {
    return new Promise((resolve, reject) => {
      let active: XMLHttpRequest | undefined, retry: ReturnType<typeof setTimeout> | undefined;
      let finishActive: (() => void) | undefined, settled = false;
      const clean = () => {clearTimeout(retry); finishActive?.(); this.pending.delete(cancel); signal?.removeEventListener('abort', abort);};
      const refuse = (error: SourceError) => {if (settled) return; settled = true; clean(); reject(error);};
      const accept = (value: any) => {if (settled) return; settled = true; clean(); resolve(value);};
      const cancelRequest = (detail: string) => {
        const request = active;
        refuse(new SourceError(false, detail));
        safeAbortXhr(request);
      };
      const abort = () => cancelRequest(this.closed ? 'closed' : 'superseded');
      const cancel = () => cancelRequest('closed');
      if (signal?.aborted) {abort(); return;}
      signal?.addEventListener('abort', abort, {once: true});
      this.pending.add(cancel);
      const attempt = (left: number) => {
        if (this.closed || signal?.aborted) { refuse(new SourceError(false, this.closed ? 'closed' : 'superseded')); return; }
        try { if (originOf(url) !== originOf(this.url)) throw new Error('Media origin changed.'); requestCredentials(url, {}, null); } catch { refuse(new SourceError(false, 'invalid media origin')); return; }
        const request = new XMLHttpRequest(); active = request;
        this.requests.add(request);
        try {
          request.open('GET', url);
          request.responseType = type;
          request.timeout = 0;
          request.withCredentials = false;
          request.setRequestHeader('Cache-Control', 'no-store');
        } catch {
          this.requests.delete(request);
          active = undefined;
          refuse(new SourceError(true, 'request failed'));
          return;
        }
        const limit = type === 'text' ? 1048576 : MEDIA_BUDGET;
        const tooLarge = () => new SourceError(false, 'media response too large', 0, type === 'arraybuffer' ? 'unsupported' : '', type === 'arraybuffer');
        const sent = this.now();
        let answered = 0, loaded = 0;
        let verifiedUrl: string | undefined, verifiedStatus = -1;
        let contentLengthChecked = false, contentLengthOver = false;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const done = () => { clearTimeout(idle); detachXhr(request); this.requests.delete(request); if (active === request) { active = undefined; finishActive = undefined; } };
        finishActive = done;
        const armIdle = () => {
          clearTimeout(idle);
          idle = setTimeout(() => {
            done();
            // Settle before abort: an XHR may dispatch abort synchronously.
            refuse(new SourceError(true, 'request timed out'));
            safeAbortXhr(request);
          }, 20000);
        };
        const invalid = (final = false, progressLoaded?: number) => {
          if (request.status === 0 && !request.responseURL) return false;
          // Kepler dispatches HEADERS_RECEIVED synchronously before assigning responseURL.
          // Defer until LOADING/DONE/load, where a missing or moved URL must still fail closed.
          if (!final && request.readyState === 2 && !request.responseURL) return false;
          if (final || verifiedUrl === undefined || request.responseURL !== verifiedUrl || request.status !== verifiedStatus) {
            try { checkResponse(url, request.responseURL, request.status, true); } catch { done(); refuse(new SourceError(false, 'media redirect')); safeAbortXhr(request); return true; }
            verifiedUrl = request.responseURL;
            verifiedStatus = request.status;
          }
          if (!contentLengthChecked || final) {
            const rawLength = request.getResponseHeader('Content-Length');
            if (rawLength !== null) {
              contentLengthChecked = true;
              contentLengthOver = Number(rawLength) > limit;
            }
          }
          // On progress events avoid touching request.response / responseText before DONE,
          // which can materialize partial copies of multi-MB buffers on every chunk.
          const size = progressLoaded !== undefined
            ? progressLoaded
            : type === 'text' ? request.responseText?.length ?? 0 : (request.response as ArrayBuffer | null)?.byteLength ?? 0;
          if (contentLengthOver || size > limit) { done(); refuse(tooLarge()); safeAbortXhr(request); return true; }
          return false;
        };
        request.onreadystatechange = () => { if (!settled && active === request && request.readyState >= 2) { if (invalid()) return; if (!answered) answered = this.now(); } };
        request.onprogress = event => {
          if (settled || active !== request || invalid(false, event.loaded)) return;
          if (event.loaded > loaded) { loaded = event.loaded; armIdle(); }
        };
        request.onload = () => {
          if (settled || active !== request) return;
          done();
          if (invalid(true)) return;
          if (type === 'text' && utf8Exceeds(request.responseText, limit)) { refuse(tooLarge()); return; }
          const status = request.status;
          if (signal?.aborted) {refuse(new SourceError(false, 'superseded')); return;}
          if (status === 503 && left > 0) { this.preparingAt = this.now(); retry = setTimeout(() => attempt(left - 1), PREPARING_MS); return; }
          if (status < 200 || status >= 300) {
            let httpCode = '';
            try { httpCode = parseHttpErrorCode(type === 'text' ? request.responseText : request.response); } catch { httpCode = ''; }
            const httpStatus = status >= 400 && status <= 599 ? status : 0;
            refuse(new SourceError(
              status === 0 || status === 408 || status === 429 || status >= 500,
              httpCode ? `status ${status} ${httpCode}` : `status ${status}`,
              httpStatus,
              '',
              false,
              httpCode,
            ));
            return;
          }
          if (type === 'arraybuffer') {
            if (!(request.response instanceof ArrayBuffer)) { refuse(new SourceError(true, 'empty media response')); return; }
            this.measure(request.response.byteLength, answered || sent, sent);
          }
          accept((type === 'text' ? request.responseText : request.response) as never);
        };
        request.onerror = () => { done(); refuse(new SourceError(true, 'request failed')); };
        request.ontimeout = () => { done(); refuse(new SourceError(true, 'request timed out')); };
        request.onabort = () => { markXhrAborted(request); done(); refuse(new SourceError(false, 'closed')); };
        try {armIdle(); request.send();} catch {done(); refuse(new SourceError(true, 'request failed'));}
      };
      attempt(PREPARING_TRIES);
    });
  }

  /**
   * One download, as a measurement of the connection. The time counted is from the server's
   * first word to the last byte, so a segment the server was still writing does not read as a
   * slow connection; when that time is too short to mean anything, the whole request is counted.
   */
  private measure(bytes: number, answered: number, sent: number): void {
    if (bytes < MEASURED_BYTES) return;
    const now = this.now();
    const ms = now - answered >= 20 ? now - answered : Math.max(1, now - sent);
    this.samples.push({bytes, ms, at: now});
    if (this.samples.length > 6) this.samples.shift();
  }

  /**
   * Opens the stream on the media element, to start at `position` (seconds into a title; on the
   * channel's timeline for a channel, where anything that is not a number means "where live
   * viewing begins"). Resolves once the first picture data is in and the clocks can be told
   * apart; a failure is reported to `failed`.
   */
  async open(position: number): Promise<void> {
    const generation = this.nextGeneration();
    const signal = this.generationController.signal;
    try {
      this.assertCurrent(generation);
      const text = await this.get(this.url, 'text', signal);
      this.assertCurrent(generation);
      const master = parseMaster(text, this.url);
      // A media playlist given directly is one muxed track.
      const video = master?.video ?? this.url, codecs = master?.codecs ?? [];
      this.renditions = master?.audio ?? [];
      const chosen = this.renditions.find(rendition => rendition.isDefault) ?? this.renditions[0];
      const [videoList, audioList] = await Promise.all([
        master ? this.get(video, 'text', signal).then(body => this.read(body, video)) : Promise.resolve(this.read(text, video)),
        chosen ? this.get(chosen.url, 'text', signal).then(body => this.read(body, chosen.url)) : Promise.resolve(null),
      ]);
      this.assertCurrent(generation);
      await this.attach(generation);
      this.assertCurrent(generation);
      const videoCodecs = codecs.filter(isVideoCodec);
      const soundOnly = codecs.length > 0 && videoCodecs.length === 0;
      const separateAudio = !!audioList && !soundOnly;
      this.tracks = [];
      // Every buffer declares only the codecs of its own selected rendition.
      // Missing fMP4 metadata is read before addSourceBuffer; MPEG-TS may ask the
      // media source to detect its container payload without invented codecs.
      const firstTrack = await this.createTrack(video, videoList, separateAudio ? videoCodecs : codecs, soundOnly ? 'audio' : separateAudio && videoCodecs.length ? 'video' : undefined, generation, separateAudio);
      if (audioList && chosen && firstTrack.kind !== 'audio') await this.createTrack(chosen.url, audioList, chosen.codecs ?? [], 'audio', generation);
      if (this.live) { await this.openLive(position, generation); return; }
      const total = Math.max(...this.tracks.map(track => track.playlist.segments.reduce((sum, segment) => sum + segment.duration, 0)));
      if (total > 0 && videoList.ended) { try { this.source.duration = total; } catch { /* the element works it out */ } }
      // Filled from where playback will begin: the element is still at zero until it is sent there.
      this.assertCurrent(generation);
      this.target = position;
      this.point(position);
      const video0 = this.tracks[0], first = segmentNumbered(video0.playlist, video0.next);
      if (first) {
        const firstMedia = await this.fetchSegmentMedia(first.url, this.generationController.signal);
        try {
          const charged = this.charge(video0.buffer, generation, firstMedia.data.byteLength, 'media');
          await this.append(video0.buffer, firstMedia.data, generation);
          // Where it ends is known, so it can be given back once played like every later segment.
          const landed = this.spans(video0.buffer);
          if (landed.length) charged.end = landed[landed.length - 1]![1];
        }
        finally { firstMedia.release(); }
        this.assertCurrent(generation);
        video0.next = first.number + 1;
        this.measureSegment(video0, firstMedia.data.byteLength, first.duration);
        try {
          const ranges = video0.buffer.buffered;
          const shift = ranges.length ? ranges.start(0) - first.start : 0;
          // A frame's worth of difference is how the picture is stored, not a shifted clock.
          this.offset = Number.isFinite(shift) && Math.abs(shift) > 0.1 ? shift : 0;
        } catch { this.offset = 0; }
        trace(`hls clock offset ${this.offset.toFixed(3)} s`);
      }
      this.assertCurrent(generation);
      this.startPump(generation);
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    }
  }

  /** A channel: begin at `position` on its timeline, or where live viewing begins. */
  private async openLive(position: number, generation: number): Promise<void> {
    this.assertCurrent(generation);
    for (const track of this.tracks) {
      this.assertCurrent(generation);
      // Each segment follows the one before it, whatever its own clock says (a new programme
      // restarts it). A device that will not do that keeps the segments' own times, and playback
      // is carried over the gaps (`cross`).
      try { track.buffer.mode = 'sequence' as never; } catch { /* the segments' own times are used */ }
    }
    this.assertCurrent(generation);
    const list = this.tracks[0].playlist;
    const wanted = Number.isFinite(position) ? this.originMs! + position * 1000 : NaN;
    const first = (Number.isFinite(wanted) ? segmentAtDate(list, wanted) : undefined) ?? liveStart(list);
    if (!first) throw new SourceError(true, 'the channel has no segments yet');
    for (const track of this.tracks) track.next = first.number;
    const result = await this.feed(this.tracks[0], first, generation);
    const landed = result === 'deferred' ? undefined : result;
    this.assertCurrent(generation);
    // Inside the segment when a moment was asked for and it holds that moment.
    const into = landed && Number.isFinite(wanted) && landed.dateMs !== undefined ? Math.max(0, Math.min(landed.end - landed.start, (wanted - landed.dateMs) / 1000)) : 0;
    this.begin = landed ? landed.start + into : NaN;
    trace(`hls channel begins at segment ${first.number}, element time ${this.begin.toFixed(2)}`);
    this.assertCurrent(generation);
    this.startPump(generation);
  }

  private read(text: string, url: string): Playlist {
    if (debugConsole) {
      trace('hls playlist ' + (url.split('/').pop() ?? '').split('?')[0] + ': ' + text.split(/\r?\n/).filter(Boolean).slice(0, 12).map(line => line.trim().replace(/[A-Za-z0-9_-]{30,}/g, '<long>')).join(' | ').slice(0, 700));
    }
    return parseMedia(text, url);
  }

  /** A source buffer for `type`, or the element's refusal of it. */
  private add(type: string): SourceBuffer {
    try { return this.source.addSourceBuffer(type); } catch (error) { throw new SourceError(false, `${type}: ${String((error as Error)?.message ?? error)}`, 0, 'unsupported'); }
  }

  private assertCurrent(generation: number, operation?: AudioOperation): void {
    if (this.closed) throw new SourceError(false, 'closed');
    if (generation !== this.generation || (operation && !operation.current())) throw new SourceError(false, 'superseded');
  }

  private attach(generation: number): Promise<void> {
    this.assertCurrent(generation);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: SourceError) => {
        clearTimeout(timer); this.source.removeEventListener('sourceopen', opened); this.pending.delete(cancel);
        if (error) reject(error); else resolve();
      };
      const opened = () => finish();
      const cancel = () => finish(new SourceError(false, 'closed'));
      if (this.closed) {cancel(); return;}
      this.pending.add(cancel);
      this.source.addEventListener('sourceopen', opened);
      timer = setTimeout(() => finish(new SourceError(false, 'media source did not open')), 10000);
      try { this.player.srcObject = this.source as never; }
      catch (error) { finish(new SourceError(false, String((error as Error)?.message ?? error))); }
    });
  }

  private mediaType(playlist: Playlist, declared: readonly string[], kind?: 'video' | 'audio', init?: ArrayBuffer, separateAudio = false): Readonly<{mime: string; kind: 'video' | 'audio'}> {
    const packets = !playlist.init && /\.ts(\?|$)/i.test(playlist.segments[0]?.url ?? '');
    let codecs = declared;
    if (!codecs.length || kind === 'audio' && codecs.length !== 1) {
      if (init) {
        try {
          const detected = mp4Codecs(init);
          // Declaring a muxed init video-only does not remove its audio bytes.
          // Refuse that ambiguous topology before adding a second audio buffer;
          // a primary init proving audio-only still remains audio-only.
          if (separateAudio && detected.some(isVideoCodec) && detected.some(codec => !isVideoCodec(codec))) throw new SourceError(false, 'muxed_primary_with_external_audio', 0, 'unsupported');
          codecs = detected.filter(codec => kind === undefined || isVideoCodec(codec) === (kind === 'video'));
        }
        catch (error) {
          if (error instanceof SourceError) throw error;
          throw new SourceError(false, 'initialization codecs unavailable', 0, 'unsupported');
        }
        if (!codecs.length || kind === 'audio' && codecs.length !== 1) throw new SourceError(false, 'initialization has no unambiguous selected track', 0, 'unsupported');
      } else if (!packets) throw new SourceError(false, 'initialization codecs unavailable', 0, 'unsupported');
      else codecs = [];
    }
    const selectedKind = kind ?? (codecs.length && !codecs.some(isVideoCodec) ? 'audio' : 'video');
    return {kind: selectedKind, mime: `${packets ? 'video/mp2t' : selectedKind === 'audio' ? 'audio/mp4' : 'video/mp4'}${codecs.length ? `; codecs="${codecs.join(',')}"` : ''}`};
  }

  /** Fetch once, resolve the exact MIME, then append those same initialization
   * bytes under the existing in-flight reservation and retained-byte budget. */
  private async createTrack(url: string, playlist: Playlist, codecs: readonly string[], kind: 'video' | 'audio' | undefined, generation: number, separateAudio = false): Promise<Track> {
    this.assertCurrent(generation);
    const init = playlist.init ? await this.getMedia(playlist.init, this.generationController.signal) : undefined;
    try {
      this.assertCurrent(generation);
      const selected = this.mediaType(playlist, codecs, kind, init?.data, separateAudio);
      const buffer = this.add(selected.mime);
      this.assertCurrent(generation);
      const track: Track = {...selected, url, playlist, buffer, next: 0, loaded: this.now()};
      this.tracks.push(track);
      if (this.live) {try {track.buffer.mode = 'sequence' as never;} catch { /* Native timestamps remain supported. */ }}
      if (init) {
        this.charge(track.buffer, generation, init.data.byteLength, 'init');
        await this.append(track.buffer, init.data, generation);
      }
      return track;
    } finally {init?.release();}
  }

  /** Wait for an existing buffer operation; closing the source retires its wait immediately. */
  private free(buffer: SourceBuffer, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) {reject(new SourceError(false, this.closed ? 'closed' : 'superseded')); return;}
      let busy = false;
      try { busy = buffer.updating; } catch { /* asked as it was removed */ }
      if (!busy) { resolve(); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: SourceError) => {
        clearTimeout(timer); buffer.removeEventListener('updateend', done); signal?.removeEventListener('abort', cancel); this.pending.delete(cancel);
        if (error) reject(error); else resolve();
      };
      const done = () => finish();
      const cancel = () => finish(new SourceError(false, signal?.aborted ? 'superseded' : 'closed'));
      this.pending.add(cancel); signal?.addEventListener('abort', cancel, {once: true});
      timer = setTimeout(done, 5000);
      buffer.addEventListener('updateend', done);
    });
  }

  private async append(buffer: SourceBuffer, data: ArrayBuffer, generation: number, operation?: AudioOperation, admit?: () => boolean): Promise<boolean> {
    const signal = operation?.controller.signal ?? this.generationController.signal;
    await this.free(buffer, signal);
    this.assertCurrent(generation, operation);
    if (data.byteLength >= LARGE_APPEND_BYTES) {
      await wait(0, signal);
      this.assertCurrent(generation, operation);
    }
    return new Promise((resolve, reject) => {
      const off = () => { buffer.removeEventListener('updateend', done); buffer.removeEventListener('error', broke); signal.removeEventListener('abort', cancel); this.pending.delete(cancel); };
      const done = () => { off(); resolve(true); };
      const broke = () => { off(); reject(new SourceError(false, 'append failed', 0, 'decode')); };
      const cancel = () => {off(); try {if (operation && buffer.updating) buffer.abort();} catch { /* source retirement owns any partial pipeline */ } reject(new SourceError(false, signal.aborted && !this.closed ? 'superseded' : 'closed'));};
      this.pending.add(cancel); signal.addEventListener('abort', cancel, {once: true});
      buffer.addEventListener('updateend', done);
      buffer.addEventListener('error', broke);
      try { this.audioMutation(generation, operation, () => {
        if (admit && !admit()) { off(); resolve(false); return; }
        buffer.appendBuffer(data);
      }); } catch (error) {
        off();
        const detail = String((error as Error)?.message ?? error);
        reject((error as Error)?.name === 'QuotaExceededError' ? new BufferFull(detail) : new SourceError(false, detail, 0, 'decode'));
      }
    });
  }

  private removeEnd(buffer: SourceBuffer, requestedTo: number): number {
    let duration = NaN;
    try { duration = Number(this.source.duration); } catch { /* duration not readable yet */ }
    let lastTrackEnd = 0;
    for (const track of this.tracks) {
      if (track.buffer !== buffer) continue;
      const last = track.playlist.segments[track.playlist.segments.length - 1];
      if (last) lastTrackEnd = Math.max(lastTrackEnd, last.start + last.duration + Math.max(0, this.offset));
    }
    return finiteRemoveEnd(requestedTo, duration, this.spans(buffer), lastTrackEnd);
  }

  /** A superseded seek/audio switch cannot remove a successor's buffered data. */
  private async remove(buffer: SourceBuffer, from: number, to: number, generation: number, operation?: AudioOperation, cohort?: RetainedCohort): Promise<void> {
    this.assertCurrent(generation, operation);
    if (!(to > from)) return;
    const signal = operation?.controller.signal ?? this.generationController.signal;
    await this.free(buffer, signal);
    this.assertCurrent(generation, operation);
    if (cohort && !this.cohortPlayed(cohort)) throw new SourceError(false, 'superseded');
    // Capture the original entries before the asynchronous removal; a successor's entries
    // can never be refunded by this operation's late updateend.
    const wholeBuffer = from <= 0 && to === Number.MAX_SAFE_INTEGER;
    let duration = NaN;
    try { duration = Number(this.source.duration); } catch { /* duration not readable yet */ }
    if (!wholeBuffer && Number.isFinite(duration) && duration >= 0 && from > duration) return;
    const nativeTo = this.removeEnd(buffer, to);
    if (!(nativeTo > from)) return;
    const removed = cohort ? cohort.entries : wholeBuffer ? [...this.retained].filter(entry => entry.buffer === buffer && entry.kind !== 'staging' &&
      (entry.kind !== 'init' || !!operation)) : [];
    const placedBefore = !wholeBuffer && !cohort ? this.placedEntries(buffer) : undefined;
    // Never add a newer append to a charge captured by this asynchronous removal.
    for (const entry of removed) entry.sealed = true;
    return new Promise((resolve, reject) => {
      const off = () => {buffer.removeEventListener('updateend', done); buffer.removeEventListener('error', broke); buffer.removeEventListener('abort', broke); signal.removeEventListener('abort', cancel); this.pending.delete(cancel);};
      const done = () => {
        off();
        try {
          this.assertCurrent(generation, operation);
          const control = this.cohortControl;
          const clock = cohort ? Number(this.player.currentTime) : NaN;
          if (cohort && (!Number.isFinite(clock) || (clock < cohort.frontier && !this.cohortStalledAtFrontier(cohort, clock)))) throw new SourceError(false, 'superseded');
          if (wholeBuffer) {
            // A successful updateend alone does not establish a whole clear. Read the actual
            // current buffer strictly: unreadable or residual ranges retain all captured charges.
            const ranges = buffer.buffered, length = ranges.length, updating = buffer.updating;
            if (!Number.isSafeInteger(length) || length !== 0 || updating) throw new SourceError(false, 'buffer not fully removed');
            this.assertCurrent(generation, operation);
            if (this.closed || generation !== this.generation || (operation && (operation.cancelled || this.audioOperation !== operation)) ||
              (cohort && (control !== this.cohortControl || !this.cohortOwned(cohort)))) throw new SourceError(false, 'superseded');
            // No native/owner callback occurs between this final proof and refund.
            for (const entry of removed) this.retained.delete(entry);
            const retired = this.cohorts.get(buffer);
            if (retired && retired.entries.every(entry => !this.retained.has(entry))) this.cohorts.delete(buffer);
          } else if (placedBefore?.length) {
            this.refundEvictedPrefix(buffer, generation, placedBefore, from <= 0 ? nativeTo : undefined);
          }
          resolve();
        } catch (error) { reject(error instanceof SourceError ? error : new SourceError(false, 'buffer removal unverified')); }
      };
      const broke = () => {off(); reject(new SourceError(false, 'buffer removal failed'));};
      const cancel = () => {off(); try {if (operation && buffer.updating) buffer.abort();} catch { /* removal may already be in flight */ } reject(new SourceError(false, signal.aborted && !this.closed ? 'superseded' : 'closed'));};
      this.pending.add(cancel); signal.addEventListener('abort', cancel, {once: true});
      buffer.addEventListener('updateend', done); buffer.addEventListener('error', broke); buffer.addEventListener('abort', broke);
      try { this.audioMutation(generation, operation, () => {
        if (cohort && !this.cohortPlayed(cohort)) throw new SourceError(false, 'superseded');
        buffer.remove(from, nativeTo);
      }); } catch (error) {off(); reject(error instanceof SourceError ? error : new SourceError(false, 'buffer removal failed'));}
    });
  }

  private spans(buffer: SourceBuffer): [number, number][] {
    try {
      const ranges = buffer.buffered, spans: [number, number][] = [];
      for (let index = 0; index < ranges.length; index++) spans.push([ranges.start(index), ranges.end(index)]);
      return spans;
    } catch { return []; }
  }

  private ranges(track: Track): string {
    return this.spans(track.buffer).map(([start, end]) => `${start.toFixed(2)}-${end.toFixed(2)}`).join(',') || 'nothing';
  }

  private covered(track: Track, position: number): boolean {
    const at = position + this.offset;
    return this.spans(track.buffer).some(([start, end]) => start <= at + 0.05 && end > at + 0.5);
  }

  /**
   * Whether `track` is already positioned for `position`: either it already covers `position`
   * or it is still empty right after `open(position)` and already aimed at the exact segment
   * for `position` so the running pump will fill it without a destructive buffer wipe.
   */
  private positioned(track: Track, position: number): boolean {
    if (this.covered(track, position)) return true;
    return this.spans(track.buffer).length === 0 && track.next === numberAt(track.playlist, position);
  }

  /** Aims every track at `position` seconds of a title. */
  private point(position: number): void {
    for (const track of this.tracks) track.next = numberAt(track.playlist, position);
  }

  private clearSeekTimer(): void {
    if (!this.seekTimer) return;
    clearTimeout(this.seekTimer);
    this.seekTimer = undefined;
  }

  /**
   * Immediately aborts in-flight fetches and pumps for an active seek burst while deferring
   * destructive SourceBuffer flushes until rapid seek presses coalesce.
   */
  cancelPendingSeek(position?: number): void {
    this.clearSeekTimer();
    this.cohortControl++;
    if (this.audioOperation) this.retireAudio(this.audioOperation);
    if (this.closed) return;
    if (position !== undefined) this.target = position;
    this.lastSeekAt = this.now();
    this.nextGeneration();
  }

  /**
   * Called before the element is sent to `position`. Answers the element's time for it.
   *
   * A title: at once. What is already buffered there is kept; otherwise the tracks are emptied
   * and filled again from the segment that holds it, and the element waits there for the data.
   *
   * A channel: once the segment that was on air at that moment is in the buffer (at once when it
   * already is). A moment that has left the channel's window is its oldest segment; one that has
   * not been broadcast yet is where live viewing begins.
   */
  seek(position: number, immediate = false): number | Promise<number> {
    this.clearSeekTimer();
    this.cohortControl++;
    if (this.audioOperation) this.retireAudio(this.audioOperation);
    if (this.audioDirty) return this.live ? Promise.reject(new SourceError(false, 'audio pipeline interrupted')) : this.elementTime(position);
    if (this.closed || !this.tracks.length) return this.live ? Promise.reject(new SourceError(false, 'closed')) : this.elementTime(position);
    if (this.live) return this.seekLive(position, immediate);
    this.target = position;
    if (!this.cohortRemoving && this.tracks.some(track => this.covered(track, position)) && this.tracks.every(track => this.positioned(track, position))) {
      // If `cancelPendingSeek()` aborted the running pump during a seek burst and the final target
      // stayed inside the buffered range, restart the loader loop so playback does not run dry.
      if (!this.pumpRuns.has(this.generation)) this.startPump(this.generation);
      return this.elementTime(position);
    }
    const now = this.now();
    const isBurst = !immediate && now - this.lastSeekAt < SEEK_BURST_WINDOW_MS;
    this.lastSeekAt = now;
    const generation = this.nextGeneration();
    const commit = () => {
      void (async () => {
        try {
          for (let i = 0; i < this.tracks.length; i++) {
            if (i > 0) await wait(0, this.generationController.signal);
            await this.remove(this.tracks[i]!.buffer, 0, Number.MAX_SAFE_INTEGER, generation);
          }
          if (generation !== this.generation || this.closed) return;
          this.point(position);
          this.startPump(generation);
        } catch (error) {
          if (generation === this.generation) this.fail(error);
        }
      })();
    };
    if (isBurst) {
      this.seekTimer = setTimeout(() => {
        this.seekTimer = undefined;
        if (generation === this.generation && !this.closed) commit();
      }, SEEK_COALESCE_MS);
    } else {
      commit();
    }
    return this.elementTime(position);
  }

  private seekLive(position: number, immediate = false): Promise<number> {
    const dateMs = this.originMs! + position * 1000;
    this.arrival?.reject(new SourceError(false, 'superseded'));
    this.arrival = undefined;
    const held = this.placed.find(entry => entry.dateMs !== undefined && dateMs >= entry.dateMs && dateMs < entry.dateMs + (entry.end - entry.start) * 1000);
    if (held && !this.cohortRemoving) {
      if (!this.pumpRuns.has(this.generation)) this.startPump(this.generation);
      return Promise.resolve(held.start + (dateMs - held.dateMs!) / 1000);
    }
    const now = this.now();
    const isBurst = !immediate && now - this.lastSeekAt < SEEK_BURST_WINDOW_MS;
    this.lastSeekAt = now;
    const generation = this.nextGeneration();
    return new Promise<number>((resolve, reject) => {
      this.arrival = {dateMs, resolve, reject};
      const commit = () => {
        void (async () => {
          try {
            for (let i = 0; i < this.tracks.length; i++) {
              if (i > 0) await wait(0, this.generationController.signal);
              await this.remove(this.tracks[i]!.buffer, 0, Number.MAX_SAFE_INTEGER, generation);
            }
            if (generation !== this.generation || this.closed) return;
            this.placed = [];
            const list = this.tracks[0].playlist;
            const on = segmentAtDate(list, dateMs), first = on ?? liveStart(list);
            if (!first) throw new SourceError(true, 'the channel has no segments');
            // A moment not broadcast yet is where live viewing begins: that is what is arrived at.
            if (!on && this.arrival) this.arrival = {...this.arrival, dateMs: first.dateMs ?? dateMs};
            for (const track of this.tracks) track.next = first.number;
            this.startPump(generation);
          } catch (error) {
            if (generation === this.generation) this.fail(error);
          }
        })();
      };
      if (isBurst) {
        this.seekTimer = setTimeout(() => {
          this.seekTimer = undefined;
          if (generation === this.generation && !this.closed) commit();
        }, SEEK_COALESCE_MS);
      } else {
        commit();
      }
    });
  }

  /** The element has arrived (or the seek was given up). */
  settled(): void { this.clearSeekTimer(); if (this.target !== undefined) this.cohortControl++; this.target = undefined; }

  private audioRanges(buffer: SourceBuffer): [number, number][] {
    try {
      const ranges = buffer.buffered, result: [number, number][] = [];
      for (let index = 0; index < ranges.length; index++) {
        const from = ranges.start(index), to = ranges.end(index);
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error();
        result.push([from, to]);
      }
      return result;
    } catch {throw new SourceError(false, 'audio buffer clock unavailable');}
  }

  /** Retiring an operation never leaves a stopped pump pretending to be current audio. */
  private retireAudio(operation: AudioOperation): void {
    if (operation.cancelled) return;
    const owns = this.audioOperation === operation, held = this.audioHold === operation;
    if (held) this.audioHold = undefined;
    if (owns) this.audioOperation = undefined;
    operation.cancelled = true;
    operation.controller.abort();
    if (!owns || operation.completed || this.closed || !operation.owner.sourceCurrent()) return;
    if (operation.mutated || operation.writing || this.audioDirty) {this.fail(new SourceError(false, 'audio pipeline interrupted')); return;}
    // This is a fresh root-source retirement operation. No retired continuation may resume a pump.
    if (operation.commitGeneration === this.generation) this.startPump(this.nextGeneration());
    else if (held && operation.commitGeneration === undefined) this.startPump(this.generation);
  }

  private audioMutation(generation: number, operation: AudioOperation | undefined, write: () => void): void {
    this.assertCurrent(generation, operation);
    if (operation) {
      if (operation.clock && !operation.clock()) throw new SourceError(false, 'audio clock moved before mutation');
      operation.owner.willMutate();
      this.assertCurrent(generation, operation); // facts can synchronously retire the original owner
      if (operation.clock && !operation.clock()) throw new SourceError(false, 'audio clock moved before mutation');
      operation.writing = true;
    }
    try {
      write();
      if (operation) {operation.mutated = true; this.audioDirty = true;}
    } finally {if (operation) operation.writing = false;}
  }

  private async audioBarrier(operation: AudioOperation): Promise<void> {
    const signal = operation.controller.signal;
    await new Promise<void>((resolve, reject) => {
      const done = () => {signal.removeEventListener('abort', cancel); resolve();};
      const cancel = () => {signal.removeEventListener('abort', cancel); reject(new SourceError(false, 'superseded'));};
      if (signal.aborted) {cancel(); return;}
      signal.addEventListener('abort', cancel, {once: true});
      void Promise.allSettled([...this.pumpRuns.values()]).then(done);
    });
  }

  /** Real media at the active element clock, not a requested URL or init segment, commits a choice. */
  selectAudio(index: number, owner: AudioSelectionOwner): AudioSelection {
    this.cohortControl++;
    if (this.audioOperation) this.retireAudio(this.audioOperation);
    const controller = new AbortController(), capturedOwner = Object.freeze({...owner});
    const operation: AudioOperation = {owner: capturedOwner, controller, baseGeneration: this.generation, cancelled: false, completed: false, mutated: false, writing: false,
      current: () => !this.closed && !operation.cancelled && this.audioOperation === operation && capturedOwner.current()
        && this.generation === (operation.commitGeneration ?? operation.baseGeneration)};
    this.audioOperation = operation;
    const done = this.changeAudio(index, operation);
    return Object.freeze({done, cancel: () => this.retireAudio(operation)});
  }

  private async changeAudio(index: number, operation: AudioOperation): Promise<void> {
    const requireCurrent = () => this.assertCurrent(operation.commitGeneration ?? operation.baseGeneration, operation);
    const staged: RetainedSegment[] = [];
    try {
      requireCurrent();
      const rendition = this.renditions[index], track = this.tracks.find(candidate => candidate.kind === 'audio');
      if (!rendition || !track) throw new SourceError(false, 'no such audio rendition');
      if (this.audioIndex() === index) {operation.completed = true; return;}
      let text: string;
      try {text = await this.get(rendition.url, 'text', operation.controller.signal);}
      catch (error) {if (error instanceof SourceError && error.status === 422) throw new AudioRenditionUnavailable(false, 'rendition playlist unavailable', 422); throw error;}
      requireCurrent();
      const playlist = this.read(text, rendition.url);
      const position = this.target ?? this.position();
      if (!Number.isFinite(position)) throw new SourceError(false, 'audio clock unavailable');
      const segment = this.live ? segmentAtDate(playlist, this.originMs! + position * 1000) : segmentNumbered(playlist, numberAt(playlist, position));
      if (!segment) throw new SourceError(false, 'audio segment unavailable at current clock');
      const now = this.target ?? this.position();
      const start = this.live && segment.dateMs !== undefined ? (segment.dateMs - this.originMs!) / 1000 : segment.start;
      if (!Number.isFinite(now) || now < start || now >= start + segment.duration) throw new SourceError(false, 'audio clock moved during preparation');
      operation.clock = () => {
        const at = this.target ?? this.position();
        return Number.isFinite(at) && at >= start && at < start + segment.duration;
      };
      // Hold new work, then let the working pump finish accepted IO and update its cursors.
      // The generation is still the working pump's until this cancellable barrier settles.
      this.audioHold = operation;
      // A waiting original pump gives up its own request/wait. An append already accepted by
      // SourceBuffer is not aborted: the barrier joins its updateend before candidate IO.
      this.pumpControllers.get(operation.baseGeneration)?.abort();
      await this.audioBarrier(operation); requireCurrent();
      if (!operation.clock()) throw new SourceError(false, 'audio clock moved during preparation');
      const stage = async (url: string) => {
        const lease = await this.getMedia(url, operation.controller.signal);
        try {
          requireCurrent();
          if (!operation.clock?.()) throw new SourceError(false, 'audio clock moved during preparation');
          const bytes = lease.data.byteLength;
          const used = () => this.retainedBytes();
          if (used() + bytes > MEDIA_BUDGET) throw new SourceError(false, 'media working set too large', 0, 'unsupported');
          const entry: RetainedSegment = {buffer: track.buffer, generation: operation.baseGeneration, bytes, kind: 'staging'};
          this.retained.add(entry); staged.push(entry);
          // Charge the exact candidate bytes before handing off the full in-flight reservation.
          return {data: lease.data, entry};
        } finally { lease.release(); }
      };
      const init = playlist.init ? await stage(playlist.init) : undefined;
      requireCurrent();
      const media = await stage(segment.url);
      requireCurrent();
      const selectedType = this.mediaType(playlist, rendition.codecs ?? [], 'audio', init?.data).mime;
      if (!operation.clock()) throw new SourceError(false, 'audio clock moved during preparation');
      let sequenceStart: number | undefined;
      if (this.live) {
        if (String(track.buffer.mode) !== 'sequence') throw new SourceError(false, 'audio sequence alignment unavailable');
        const placed = this.placedAt(Number(this.player.currentTime));
        if (!placed || placed.dateMs === undefined || segment.dateMs === undefined) throw new SourceError(false, 'audio alignment unavailable');
        sequenceStart = placed.start + (segment.dateMs - placed.dateMs) / 1000;
      }
      // All candidate bytes are in hand. The actually committed track/pump stayed live until here.
      operation.commitGeneration = this.nextGeneration();
      requireCurrent();
      await this.remove(track.buffer, 0, Number.MAX_SAFE_INTEGER, operation.commitGeneration, operation);
      requireCurrent();
      if (this.audioRanges(track.buffer).length) throw new SourceError(false, 'previous audio remained after removal');
      // Clearing samples does not change a SourceBuffer's decoding type. Replace
      // it only when the resolved type changes, including container-only TS types.
      if (selectedType !== track.mime) {
        const previous = track.buffer;
        this.audioMutation(operation.commitGeneration, operation, () => this.source.removeSourceBuffer(previous));
        requireCurrent();
        this.audioMutation(operation.commitGeneration, operation, () => {
          const replacement = this.add(selectedType);
          requireCurrent();
          track.buffer = replacement; track.mime = selectedType;
        });
        requireCurrent();
        for (const entry of staged) entry.buffer = track.buffer;
        if (this.live) this.audioMutation(operation.commitGeneration, operation, () => {track.buffer.mode = 'sequence' as never;});
      }
      if (sequenceStart !== undefined) {
        await this.free(track.buffer, operation.controller.signal); requireCurrent();
        this.audioMutation(operation.commitGeneration, operation, () => {track.buffer.timestampOffset = sequenceStart!;});
      }
      if (init) {
        await this.append(track.buffer, init.data, operation.commitGeneration, operation);
        init.entry.kind = 'init';
      }
      requireCurrent();
      await this.append(track.buffer, media.data, operation.commitGeneration, operation);
      media.entry.kind = 'media';
      requireCurrent();
      const clock = Number(this.player.currentTime);
      const audible = this.audioRanges(track.buffer);
      media.entry.end = audible[audible.length - 1]?.[1];
      if (!audible.some(([from, to]) => from <= clock && to > clock)) throw new SourceError(false, 'selected audio did not cover the playback clock');
      track.url = rendition.url; track.playlist = playlist; track.loaded = this.now(); track.next = segment.number + 1;
      track.bytesPerSecond = undefined;
      this.measureSegment(track, media.data.byteLength, segment.duration);
      requireCurrent();
      this.audioDirty = false; operation.completed = true;
      if (this.audioHold === operation) this.audioHold = undefined;
      this.startPump(operation.commitGeneration);
    } catch (error) {
      const held = this.audioHold === operation;
      if (held) this.audioHold = undefined;
      if (operation.current() && operation.owner.sourceCurrent()) {
        if (operation.mutated || operation.writing || this.audioDirty || (error instanceof SourceError && error.refused === 'unsupported')) this.fail(error);
        else if (operation.commitGeneration === this.generation) this.startPump(this.nextGeneration());
        else if (held && operation.commitGeneration === undefined) this.startPump(this.generation);
      }
      operation.completed = true;
      throw error;
    } finally {
      for (const entry of staged) if (entry.kind === 'staging') this.retained.delete(entry);
    }
  }

  // ── A channel's segments in the element's time ──────────────────────────

  /** The segment in the buffer that holds the element's time `now`: the one it is in, else the
   * last one that began before it. */
  private placedAt(now: number): Placed | undefined {
    let before: Placed | undefined;
    for (const entry of this.placed) {
      if (now >= entry.start - 0.05 && now < entry.end) return entry;
      if (entry.start <= now && (!before || entry.start > before.start)) before = entry;
    }
    return before ?? this.placed[0];
  }

  /** Fetches and appends one segment of `track`. For the first track of a channel, answers where
   * it landed in the element's time. */
  private async feed(track: Track, segment: Segment, generation: number, signal = this.generationController.signal): Promise<Placed | 'deferred' | undefined> {
    this.assertCurrent(generation);
    const buffer = track.buffer;
    const current = () => generation === this.generation && !this.closed && this.tracks.includes(track) && track.buffer === buffer;
    await this.retirePlayedCohorts(generation);
    if (this.cohorts.has(track.buffer)) return 'deferred';
    const media = await this.fetchSegmentMedia(segment.url, signal);
    const clock = this.live && track === this.tracks[0];
    let before: [number, number][] = [];
    let charged: RetainedSegment | undefined;
    try {
      if (!current()) return undefined;
      const bytes = media.data.byteLength;
      const later = () => { track.deferred = {number: segment.number, bytes}; return 'deferred' as const; };
      if (!(await this.admit(track, bytes, generation))) return current() ? later() : undefined;
      if (!current()) return undefined;
      const put = () => this.append(buffer, media.data, generation, undefined, () => {
        // free() and native listeners can yield/reenter. Reprove the freeze at
        // the final admission point, before either charging or native append.
        if (!current() || this.cohorts.has(buffer)) return false;
        charged = this.charge(buffer, generation, bytes, 'media', true);
        before = this.spans(buffer);
        return true;
      });
      /** The element took none of it. From here on it is trusted with what it held, no more. */
      const refused = (error: unknown) => {
        if (!(error instanceof BufferFull)) throw error;
        if (charged) this.retained.delete(charged);
        charged = undefined;
        const fixed = [...this.retained].reduce((sum, entry) => sum + (entry.kind === 'media' ? 0 : entry.bytes), 0);
        this.capacity = Math.min(this.capacity, Math.max(this.retainedBytes(), fixed + bytes));
      };
      let appended: boolean;
      try { appended = await put(); } catch (error) {
        refused(error);
        await this.evictPlayedPrefix(generation, PRESSURE_BEHIND_S);
        this.assertCurrent(generation);
        try { appended = await put(); } catch (again) {
          refused(again);
          if (this.aheadOf(track) <= LAST_RESORT_AHEAD_S) throw again;
          return later();
        }
      }
      if (!appended) return 'deferred';
      track.deferred = undefined;
    } finally { media.release(); }
    if (!current()) return undefined;
    const after = this.spans(track.buffer);
    if (charged && after.length) {
      const prevMax = before.length ? before[before.length - 1]![1] : -Infinity;
      const afterMax = after[after.length - 1]![1];
      const noEarlierStart = !before.length || after[0]![0] >= before[0]![0] - 0.05;
      if (afterMax > prevMax && noEarlierStart) charged.end = afterMax;
      this.refundEvictedPrefix(buffer, generation);
    }
    track.next = segment.number + 1;
    this.measureSegment(track, media.data.byteLength, segment.duration);
    if (!clock) return undefined;
    // Where it landed: the stretch of the buffer that is new. It follows the last segment when
    // the device places segments in sequence (or the stream's clock simply went on); after a
    // change of programme on a device that does not, it is a stretch somewhere else.
    const last = this.placed[this.placed.length - 1];
    let landed: [number, number] | undefined;
    const grown = last ? after.find(([start, end]) => start <= last.end + 0.25 && end > last.end + 0.05) : undefined;
    if (grown && last) landed = [last.end, grown[1]];
    else {
      const fresh = after.find(([start, end]) => !before.some(([s, e]) => Math.abs(s - start) < 0.01 && Math.abs(e - end) < 0.01));
      const was = fresh ? before.find(([s]) => Math.abs(s - fresh[0]) < 0.01) : undefined;
      if (fresh) landed = [was ? was[1] : fresh[0], fresh[1]];
    }
    if (!landed) return undefined;
    const entry: Placed = {number: segment.number, start: landed[0], end: landed[1], ...(segment.dateMs !== undefined ? {dateMs: segment.dateMs} : {})};
    this.placed.push(entry);
    const arrival = this.arrival;
    if (arrival) {
      // The moment asked for is in this segment, or (clamped to the channel's window) before it.
      const length = (entry.end - entry.start) * 1000;
      if (entry.dateMs === undefined || arrival.dateMs < entry.dateMs + length) {
        this.arrival = undefined;
        arrival.resolve(entry.start + (entry.dateMs === undefined ? 0 : Math.max(0, arrival.dateMs - entry.dateMs) / 1000));
      }
    }
    return entry;
  }

  /** A channel on a device that keeps the segments' own times: where the buffer stops because the
   * next segment landed elsewhere (a change of programme), playback is carried to it. */
  private cross(): void {
    const now = Number(this.player.currentTime);
    const here = this.placedAt(now);
    if (!here || this.player.paused || now < here.end - 0.2) return;
    const next = this.placed.find(entry => entry.number === here.number + 1);
    if (!next || Math.abs(next.start - here.end) < 0.25) return;
    trace(`hls channel carried from ${now.toFixed(2)} to ${next.start.toFixed(2)}`);
    try { this.player.currentTime = next.start + 0.01; } catch { /* the next pass tries again */ }
  }

  /** Whether the element's clock may be moved: no seek is on its way, and no audio choice, which
   * is proven against that clock, is being made. */
  private settledClock(): boolean {
    return !this.closed && this.target === undefined && !this.arrival && (!this.audioOperation || this.audioOperation.completed);
  }

  /** The stretches of the element's time that every track has media for. */
  private playable(): [number, number][] {
    let shared: [number, number][] | undefined;
    for (const track of this.tracks) {
      const spans = this.spans(track.buffer);
      shared = shared
        ? shared.flatMap(([from, to]) => spans.map(([start, end]): [number, number] => [Math.max(from, start), Math.min(to, end)]).filter(([start, end]) => end - start > 0.02))
        : spans;
    }
    return (shared ?? []).sort((a, b) => a[0] - b[0]);
  }

  /**
   * Where a title's media goes on after the hole that playback stands at, or undefined when there
   * is none: there is media to play here, the hole is longer than `longest`, or a segment that is
   * still to come fills it.
   */
  private afterGap(edge = GAP_EDGE_S, longest = MAX_GAP_S): number | undefined {
    if (this.live || !this.settledClock()) return undefined;
    const now = Number(this.player.currentTime);
    if (!Number.isFinite(now)) return undefined;
    const ranges = this.playable(), here = ranges.find(([start, end]) => start <= now + 0.05 && end > now);
    if (here && here[1] - now > edge) return undefined;
    const from = here ? here[1] : now, next = ranges.find(([start]) => start > from);
    if (!next || next[0] - from > longest) return undefined;
    const filling = this.tracks.some(track => {
      const segment = segmentNumbered(track.playlist, track.next);
      return !!segment && this.elementTime(segment.start) < next[0] - 0.05;
    });
    return filling ? undefined : next[0];
  }

  /** A title: playback that has stopped at a small hole in the buffer is carried to its far side. */
  private crossGap(): void {
    const at = Number(this.player.currentTime), now = this.now();
    if (this.player.paused || !this.still || at !== this.still.at) { this.still = {at, since: now}; return; }
    if (now - this.still.since < GAP_STILL_MS) return;
    this.passGap();
  }

  private passGap(edge?: number): number | undefined {
    const next = this.afterGap(edge);
    if (next === undefined) return undefined;
    this.gap = this.gap?.next === next ? {next, tries: this.gap.tries + 1} : {next, tries: 1};
    if (this.gap.tries > GAP_TRIES) return undefined;
    const to = next + 0.01;
    trace(`hls carried over a gap from ${Number(this.player.currentTime).toFixed(2)} to ${to.toFixed(2)}`);
    this.still = undefined;
    try { this.player.currentTime = to; } catch { return undefined; }
    return to;
  }

  /**
   * Playback has stopped although there is media for it: over a hole a decoder stopped well short
   * of, else a step so short that nothing is missed, which makes the element start its decoders
   * again. Answers the element's time it was sent to, or undefined when there is nothing to try.
   */
  nudge(): number | undefined {
    if (!this.settledClock()) return undefined;
    const carried = this.passGap(LAST_AHEAD_S);
    if (carried !== undefined) return carried;
    const now = Number(this.player.currentTime);
    if (!(this.bufferedSeconds() > NUDGE_S * 2)) return undefined;
    try { this.player.currentTime = now + NUDGE_S; } catch { return undefined; }
    return now + NUDGE_S;
  }

  /** Whether every segment of a title is in hand. */
  private complete(): boolean {
    return !this.live && this.tracks.length > 0 && this.tracks.every(track => track.playlist.ended && !segmentNumbered(track.playlist, track.next));
  }

  /** Whether playback that stands still has media to go on with, so that waiting for more would
   * not help: enough at its place, or some past a hole that nothing will fill. */
  canGoOn(): boolean {
    return this.bufferedSeconds() >= (this.complete() ? LAST_AHEAD_S : STALL_AHEAD_S) || this.afterGap(STALL_AHEAD_S, Infinity) !== undefined;
  }

  /** Whether a title has played all there is of it, or stands where the decoders stop short of that. */
  atEnd(): boolean {
    return this.complete() && this.bufferedSeconds() < LAST_AHEAD_S && this.afterGap(LAST_AHEAD_S, Infinity) === undefined;
  }

  /** A channel: what has been played and left behind is given back. */
  private async trim(generation: number, behindSeconds = BEHIND_S): Promise<void> {
    const now = Number(this.player.currentTime), here = this.placedAt(now);
    if (!here || this.arrival) return;
    const pressed = behindSeconds < BEHIND_S;
    let kept = pressed ? Math.max(0, now - here.start) : 0, index = this.placed.indexOf(here) - 1;
    for (; index >= 0 && kept < behindSeconds; index--) kept += this.placed[index]!.end - this.placed[index]!.start;
    // Oldest first, so that what is left always starts later than what has gone.
    for (const entry of this.placed.slice(0, index + 1)) {
      const from = this.placed.every(other => other.start >= entry.start) ? 0 : entry.start;
      const to = pressed ? entry.end - REMOVE_EDGE_S : entry.end;
      for (const track of this.tracks) if (!this.cohorts.has(track.buffer)) await this.remove(track.buffer, from, to, generation);
      this.assertCurrent(generation);
      this.placed.splice(this.placed.indexOf(entry), 1);
    }
  }

  /** Keeps each track filled a little ahead of where playback is. */
  private startPump(generation: number): void {
    if (this.closed || this.audioHold || generation !== this.generation || this.pumpRuns.has(generation)) return;
    const controller = new AbortController();
    this.pumpControllers.set(generation, controller);
    const run = this.pump(generation, controller.signal);
    this.pumpRuns.set(generation, run);
    void run.then(reason => {
      if (this.pumpRuns.get(generation) === run) this.pumpRuns.delete(generation);
      if (this.pumpControllers.get(generation) === controller) this.pumpControllers.delete(generation);
      // A hold can be retired while an old run is completing. Resume only that current root.
      if (reason === 'held' && !this.closed && !this.audioHold && generation === this.generation) this.startPump(generation);
    });
  }

  private async pump(generation: number, signal: AbortSignal): Promise<void | 'held'> {
    try {
      while (generation === this.generation && !this.closed) {
        if (this.audioHold) return 'held';
        await this.retirePlayedCohorts(generation);
        await this.evictPlayedPrefix(generation);
        if (generation !== this.generation || this.closed) return;
        if (this.audioHold) return 'held';
        const position = this.target ?? this.position();
        let fed = false, finished = true;
        if (this.live) this.cross(); else this.crossGap();
        // Missing current coverage gets the first admission opportunity on every pass.
        const ordered = [...this.tracks].sort((a, b) => Number(this.coversCurrent(a)) - Number(this.coversCurrent(b)));
        for (const track of ordered) {
          if (this.audioHold) return 'held';
          // A playlist that is still growing (or sliding) is read again for its new segments.
          const reload = this.live ? Math.min(RELOAD_MS, Math.max(1000, track.playlist.targetDuration * 500)) : RELOAD_MS;
          if (!track.playlist.ended && track.next >= track.playlist.sequence + track.playlist.segments.length && this.now() - track.loaded > reload) {
            let playlist: Playlist | undefined;
            try { playlist = this.read(await this.get(track.url, 'text', signal), track.url); } catch (error) {
              // A dropped connection costs nothing while there is media to play: the list held
              // still stands, and it is asked for again until the buffer is nearly empty.
              const passing = error instanceof SourceError && error.network && !signal.aborted;
              if (!passing || this.bufferedSeconds() <= RELOAD_RESERVE_S) throw error;
              trace(`hls playlist reload failed, retrying: ${error.message}`);
            }
            if (generation !== this.generation || this.closed) return;
            if (this.audioHold) return 'held';
            if (playlist) { track.playlist = playlist; track.loaded = this.now(); }
            else track.loaded = this.now() - reload + RELOAD_RETRY_MS;
          }
          const segment = segmentNumbered(track.playlist, track.next);
          if (!segment) { if (!track.playlist.ended) finished = false; continue; }
          finished = false;
          if (this.live) {
            // Enough is held ahead unless a seek is still waiting for its segment.
            const last = this.placed[this.placed.length - 1];
            if (!this.arrival && last && last.end - Number(this.player.currentTime) > this.aheadTarget() && Number(this.player.currentTime) >= this.placed[0].start - 0.05) continue;
          } else if (segment.start > position + this.aheadTarget()) continue;
          // A sealed buffer admits no new media until its exact old cohort is gone.
          if (this.waitForCohort(track, generation)) continue;
          // Room is made before the download, so that a segment is not fetched to be thrown away.
          // Its size is known when it was refused before, and expected from the track's rate if not.
          const size = track.deferred?.number === segment.number ? track.deferred.bytes : undefined;
          const ready = size !== undefined ? await this.admit(track, size, generation)
            : await this.makeRoom((track.bytesPerSecond ?? 0) * segment.duration, generation) || this.aheadOf(track) <= ESTIMATE_RESERVE_S;
          if (this.audioHold) return 'held';
          if (!ready) continue;
          try {
            const outcome = await this.feed(track, segment, generation, signal);
            if (outcome === 'deferred') continue;
          } catch (error) {
            // A channel's segment that the server no longer has (viewing was paused while the
            // channel moved on): the playlist is read again, and playback goes on from the oldest
            // segment it still lists. A segment the playlist still names is a real failure.
            const gone = this.live && error instanceof SourceError && (error.status === 404 || (error.status === 410 && error.httpCode !== 'stream_replaced'));
            if (!gone || generation !== this.generation) throw error;
            const playlist = this.read(await this.get(track.url, 'text', signal), track.url);
            if (generation !== this.generation) return;
            if (this.audioHold) return 'held';
            track.playlist = playlist; track.loaded = this.now();
            if (track.next >= playlist.sequence) throw error;
            continue;
          }
          if (generation !== this.generation) return;
          if (this.audioHold) return 'held';
          fed = true;
          if (debugConsole) trace(`hls ${track.kind} segment ${segment.number} (${segment.start.toFixed(2)}+${segment.duration.toFixed(2)}) buffered ${this.ranges(track)} at ${Number(this.player.currentTime).toFixed(2)}`);
        }
        if (this.audioHold) return 'held';
        if (this.live && fed) await this.trim(generation);
        if (finished) { try { if (this.source.readyState === 'open') this.source.endOfStream(); } catch { /* already ended */ } }
        await wait(fed ? 0 : IDLE_MS, signal);
      }
    } catch (error) {
      if (signal.aborted && generation === this.generation && !this.closed) return 'held';
      if (generation === this.generation) this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const known = error instanceof SourceError ? error : new SourceError(false, String((error as Error)?.message ?? error));
    if (known.message === 'closed' || known.message === 'superseded') return;
    this.arrival?.reject(known);
    this.arrival = undefined;
    this.failed(known);
  }

  close(): void {
    if (this.closed) return;
    this.clearSeekTimer();
    this.stopExposure();
    this.closed = true;
    if (this.audioOperation) this.retireAudio(this.audioOperation);
    this.nextGeneration();
    for (const cancel of [...this.pending]) cancel();
    this.pending.clear();
    this.arrival?.reject(new SourceError(false, 'closed'));
    this.arrival = undefined;
    for (const request of [...this.requests]) safeAbortXhr(request);
    this.requests.clear();
    this.mediaWaiters.length = 0;
    this.retained.clear();
    this.cohorts.clear();
    this.cohortRemoving = undefined;
    this.pumpRuns.clear();
    this.pumpControllers.clear();
    this.tracks = [];
    this.renditions = [];
    this.placed = [];
    this.samples = [];
  }
}
