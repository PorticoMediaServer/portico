import {abortError} from '../abort-lifetime.ts';
import {appLog} from '../app-log.ts';
import type {
  PlaybackChange as ApiPlaybackChange,
  PlaybackProgress as ApiPlaybackProgress,
  PlaybackStart as ApiPlaybackStart,
  PlaybackStop as ApiPlaybackStop,
} from '../../../contracts/src/next/api.ts';
import {PlaybackApiError, call, idempotencyKey, type V1Http} from './http.ts';
import {playbackPath} from './routes.ts';
/**
 * Playback sessions and the controller that plays one on a `MediaPlayer`.
 *
 * `SessionsClient` is the wire. A start sends an `Idempotency-Key`: the server answers 201 with
 * the session, 200 for a repeat of the same key, or 202 while the stream gets ready. A 202 already
 * is the session (it has its id); the same request is sent again after `retryAfterMs` until the
 * stream is ready. A change (`PATCH`) names only what changes. Progress is the latest position.
 * Stop is safe to repeat. A session lives in the server's memory: after a server restart it is
 * unknown (404), and the controller starts the title again where it was.
 *
 * `PlaybackSessionController` is what a platform wires: it owns the presentation gate, the
 * progress reporter and the player port, serialises changes, and ends cleanly when the server
 * ends the session (stopped from another device, removed access, an administrator). A session
 * another request made is handed to it with `attach`; a session the server no longer knows is
 * given back to the owner (`onLeaseExpired`) so the title starts again where it was instead of
 * showing an error.
 */
import {GenerationGate} from './generation.ts';
import type {MediaPlayer, PlayerEvent, PlayerObservation} from './port.ts';
import type {QualityRequest} from './quality.ts';
import type {PlayerFailureCode} from '../client-profile.ts';
import {ProgressReporter, type ProgressAnswer, type ProgressReport, type ProgressReporterOptions} from './progress.ts';
import {ContractError, obj, parseSession, parseSessionEnd, type DiscTitleRef, type Session, type SessionEnd} from './types.ts';
import {requireSessionChangeCurrent, sessionChangeCurrent, type SessionChangeContext} from './change-context.ts';
export type {SessionChangeContext} from './change-context.ts';

export type StartTarget =
  | Readonly<{itemId: string}>
  | Readonly<{channel: string}>
  | Readonly<{queue: Readonly<{queueId: string; entryId: string}>}>;

export type StartOptions = Readonly<{
  versionId?: string;
  /** One title of a disc. The server cannot play discs yet and refuses such a start by name. */
  discTitle?: DiscTitleRef;
  startPositionMs?: number;
  startFrom?: 'resume' | 'beginning' | 'live' | 'startOver';
  state?: 'playing' | 'paused';
  /** A quality the viewer chose for this playback. A start that names none gets the quality saved
   * in Settings on this device, which the server reads itself. */
  quality?: QualityRequest;
  audio?: Readonly<{trackId: string}>;
  subtitles?: Readonly<{trackId: string | null; delivery?: 'auto' | 'sidecar' | 'embeddedClient' | 'burn'}>;
  /** `cellular` when the app knows it is on mobile data; the server tells home from away. */
  network?: 'local' | 'remote' | 'cellular';
  /** Another device's request to play here that this start answers (playback moving here). */
  requestId?: string;
}>;

export type SessionChange = Readonly<{
  /** Plan again from this device's capability document, keeping this playback's choices. */
  replan?: boolean;
  state?: 'playing' | 'paused';
  versionId?: string;
  audio?: Readonly<{trackId: string}>;
  subtitles?: Readonly<{trackId: string | null; delivery?: 'auto' | 'sidecar' | 'embeddedClient' | 'burn'}>;
  quality?: QualityRequest;
  seek?: Readonly<{positionMs: number; id: string}>;
  subtitleOffsetMs?: number;
  /** Where the player is now: a change that starts a new presentation starts it there. */
  positionMs?: number;
  /** The player could not play the current presentation. The server remembers that for this file
   * on this device and moves the session to the next way of playing it (`unsupported_media`: there is none). */
  failure?: Readonly<{code: PlayerFailureCode; detail?: string; generation?: number}>;
}>;

/** Whether a change makes the server plan the presentation again (so the player's position should travel with it). */
const replans = (c: SessionChange) => c.replan === true || c.versionId !== undefined || c.audio !== undefined || c.quality !== undefined || c.subtitles !== undefined || c.failure !== undefined;

export type Timers = Readonly<{now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void}>;

/** The stream is getting ready: players show the catalogue key while the same start is sent again. */
export type StartPreparation = Readonly<{messageId: 'player.preparing.slowStart'; retryAfterMs: number}>;

/** The session a 202 named while its stream got ready. It exists on the server from that answer on. */
export type PreparingSessionView = Session;
export type StartContext = Readonly<{
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  onPreparing?: (retryAfterMs: number, preparation: StartPreparation) => void;
  /** Called once with the session a 202 named. What it returns is run if the start is then
   * abandoned, so a session nobody will play is stopped rather than left to run out. */
  capturePreparing?: (session: PreparingSessionView) => (() => void | Promise<void>) | undefined;
}>;
const startRetired = () => Object.assign(new Error('Playback start retired'), {name: 'AbortError'});
/** Clones and freezes a plain wire payload directly without JSON stringify/parse round-trips. */
const cloneAndFreezeWire = <T,>(value: T): T => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map(item => item === undefined ? null : cloneAndFreezeWire(item))) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) copy[key] = cloneAndFreezeWire(child);
  }
  return Object.freeze(copy) as T;
};

/** A 202's wait and the session it names. */
export function parseStartPreparation(value: unknown): Readonly<{retryAfterMs: number; session?: PreparingSessionView}> {
  const wait = obj(value) ? value.retryAfterMs : undefined;
  const retryAfterMs = typeof wait === 'number' && Number.isFinite(wait) ? Math.min(10_000, Math.max(250, Math.round(wait))) : 1000;
  let session: Session | undefined;
  try { session = parseSession(value); } catch { session = undefined; }
  return Object.freeze({retryAfterMs, ...(session ? {session} : {})});
}

export class SessionsClient {
  private http: V1Http;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (timer: unknown) => void;
  constructor(http: V1Http, timers: Timers = {}) {
    this.http = http;
    this.setTimer = timers.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = timers.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** Start, or send the same start again. A 202 waits and sends it again, with the same key and
   * body, until the stream is ready, the server refuses, or the caller moves on. */
  async start(target: StartTarget, options: StartOptions, key: string, extra: StartContext = {}): Promise<Session> {
    return this.startOriginal(target, options, key, extra, parseSession);
  }

  /** `start` with the caller's own reading of the answer (a channel's view beside the session). */
  /** `identify` reads the answer's id and generation for a session the title parser does not take (a live channel's). */
  async startResponse<T>(target: StartTarget, options: StartOptions, key: string, extra: StartContext, decode: (body: unknown) => T,
    identify?: (body: unknown) => Readonly<{id: string; generation: number}>): Promise<Readonly<{id: string; generation: number; body: T}>> {
    return this.startOriginal(target, options, key, extra, body => {
      const session = identify ? identify(body) : (({id, presentation}) => ({id, generation: presentation.generation}))(parseSession(body));
      return {id: session.id, generation: session.generation, body: decode(body)};
    });
  }

  private async startOriginal<T>(target: StartTarget, options: StartOptions, key: string, extra: StartContext, read: (body: unknown) => T): Promise<T> {
    const http = this.http, signal = extra.signal, isCurrent = extra.isCurrent;
    const onPreparing = extra.onPreparing, capturePreparing = extra.capturePreparing;
    const setTimer = this.setTimer, clearTimer = this.clearTimer;
    if (typeof key !== 'string') throw new ContractError('start key');
    let body: ApiPlaybackStart;
    try {body = JSON.parse(JSON.stringify({...target, ...options} satisfies ApiPlaybackStart));} catch {throw new ContractError('start request');}
    const request = Object.freeze({method: 'POST' as const, path: playbackPath('POST /v1/playback/sessions'),
      headers: Object.freeze({'Idempotency-Key': key}), body: Object.freeze(body), signal});
    const current = () => {try {return (isCurrent ? isCurrent() === true : true) && !signal?.aborted;} catch {return false;}};
    const check = () => {if (!current()) throw startRetired();};
    let prepared: Session | undefined;
    let abandon: (() => void | Promise<void>) | undefined;
    try {
      for (;;) {
        check();
        const r = await call(http, request, [201, 200, 202]);
        if (r.status !== 202) {
          const result = read(r.body);
          if (prepared && parseSession(r.body).id !== prepared.id) throw new ContractError('preparation session changed');
          return result;
        }
        const preparing = parseStartPreparation(r.body);
        if (preparing.session && !prepared) {
          prepared = preparing.session;
          abandon = capturePreparing?.(prepared);
        }
        check();
        const wait = preparing.retryAfterMs;
        onPreparing?.(wait, Object.freeze({messageId: 'player.preparing.slowStart', retryAfterMs: wait}));
        check();
        await new Promise<void>((resolve, reject) => {
          let done = false, timer: unknown, assigned = false;
          const finish = (error?: unknown) => {
            if (done) return;
            done = true;
            signal?.removeEventListener('abort', aborted);
            if (assigned) {try {clearTimer(timer);} catch { /* Listener and promise still retire. */ }}
            if (error === undefined) resolve(); else reject(error);
          };
          const aborted = () => finish(startRetired());
          signal?.addEventListener('abort', aborted, {once: true});
          if (!current()) {aborted(); return;}
          try {
            timer = setTimer(() => finish(), wait); assigned = true;
            if (done) {try {clearTimer(timer);} catch { /* A supplied timer may settle synchronously. */ }}
          } catch (error) {finish(error);}
        });
      }
    } catch (error) {
      // A session the server made while its stream got ready is stopped when nobody will play it.
      if (prepared) {
        if (abandon) {try {void Promise.resolve(abandon()).catch(() => {});} catch { /* Keep the start's own failure. */ }}
        else void this.stop(prepared.id).catch(() => {});
      }
      throw error;
    }
  }

  async get(id: string, signal?: AbortSignal): Promise<Session> {
    return parseSession((await call(this.http, {method: 'GET', path: playbackPath('GET /v1/playback/sessions/{id}', {id}), signal})).body);
  }

  /** A change to a running session. Only what is sent changes. */
  async patch(id: string, change: SessionChange, signal?: AbortSignal): Promise<Session> {
    const body = change satisfies ApiPlaybackChange;
    return parseSession((await call(this.http, {method: 'PATCH', path: playbackPath('PATCH /v1/playback/sessions/{id}', {id}), body, signal})).body);
  }

  /** Stop, with the final position. A session the server no longer knows (it restarted, or already
   * ended it) is stopped. So is one whose stop got no answer: the outbox keeps it, and the final
   * position is sent when the server is back.
   *
   * A position with its play's token is still worth saving after the session is gone, so it is not
   * the caller's to cancel: `signal` ends the caller's wait, never the write on its way to the
   * outbox. Without the token a late position means nothing, and `signal` ends the request. */
  async stop(id: string, position?: StopPosition, signal?: AbortSignal): Promise<void> {
    const body = typeof position === 'number' ? {positionMs: position} : position;
    const wireBody: ApiPlaybackStop | undefined = body ? {...body, positionMs: Math.max(0, Math.round(body.positionMs))} satisfies ApiPlaybackStop : undefined;
    const outlivesCaller = !!wireBody?.progressToken;
    const request = {method: 'DELETE', path: playbackPath('DELETE /v1/playback/sessions/{id}', {id}), ...(signal && !outlivesCaller ? {signal} : {}),
      ...(wireBody ? {body: wireBody} : {})} as const;
    const sent = call(this.http, request, [204, 200]).then(() => {}, e => {
      const gone = e instanceof PlaybackApiError && (e.status === 404 || e.status === 410);
      if (!gone && (e as {code?: unknown} | null)?.code !== 'sync_pending') throw e;
    });
    if (!signal || !outlivesCaller) return sent;
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(abortError('Playback stop wait ended'));
      signal.addEventListener('abort', aborted, {once: true});
      void sent.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
      if (signal.aborted) aborted();
    });
  }

  /** One progress report: a single attempt with a short deadline. A failed one is replaced by the next. */
  async progress(id: string, report: ProgressReport, signal?: AbortSignal): Promise<ProgressAnswer> {
    const body = report satisfies ApiPlaybackProgress;
    const r = await call(this.http, {method: 'PUT', path: playbackPath('PUT /v1/playback/sessions/{id}/progress', {id}), body, deadlineMs: 5000, singleAttempt: true, ...(signal ? {signal} : {})}, [200]);
    const v = obj(r.body) ? r.body : {};
    return Object.freeze({...(typeof v.expiresAt === 'string' ? {expiresAt: v.expiresAt} : {}), ...(typeof v.reportEveryMs === 'number' ? {reportEveryMs: v.reportEveryMs} : {}),
      ...(typeof v.generation === 'number' ? {generation: v.generation} : {})});
  }
}

export type StopPosition = number | Readonly<{progressToken: string; positionMs: number; madeAgoMs: number; playClockMs: number}>;

/** Final stop context captured when detaching an active controller before `stopPlayback()` runs. */
export type CapturedFinalStop = Readonly<{
  sessionId: string;
  finalFlush: Promise<void>;
  finalPayload(fallbackPositionMs?: number): StopPosition | undefined;
}>;

export type ControllerPhase = 'idle' | 'starting' | 'preparing' | 'active' | 'ended' | 'error';

export type ControllerSnapshot = Readonly<{
  phase: ControllerPhase;
  /** Present only after a genuine 202; no fabricated session is installed. */
  preparation?: StartPreparation;
  session?: Session;
  /** The last reading of the current presentation (position, state). */
  observation?: PlayerObservation;
  error?: PlaybackApiError | Error;
  /** Why the server ended the session (phase "ended"): "terminated" by an administrator with
   * their message, "access_removed"… Absent when this device stopped it. Show it with
   * `sessionEndMessage`. */
  ended?: SessionEnd;
  /** A change is being sent. */
  changing: boolean;
}>;

export type ControllerOptions = Readonly<{
  http: V1Http;
  player: MediaPlayer;
  timers?: Timers;
  key?: () => string;
  reporter?: Partial<Pick<ProgressReporterOptions, 'onConnection'>>;
  /** Called when the server ended the session (transfer committed, admin terminate, stop elsewhere). */
  onServerEnded?: (session: Session, end: SessionEnd) => void;
  /**
   * The server no longer knows the session (it restarted, or the session ran out while this
   * device could not report: a sleeping laptop, a long outage). The owner starts the title again
   * at `positionMs` (a queue restarts its entry). Without it the controller restarts a plain item
   * start by itself; anything else ends.
   */
  onLeaseExpired?: (session: Session, positionMs: number) => void;
  /**
   * Whether a seek in this session goes through the server. Default `seekNeedsServer`. A platform
   * whose streams publish the whole timeline (the web: a seek is a request for a later segment and
   * the server follows) answers false.
   */
  serverSeek?: (session: Session) => boolean;
  /** The viewer's present intent, asked when a presentation loads (a change made while paused
   * stays paused). Default: the server's session state. */
  wantsPlaying?: () => boolean;
}>;

/**
 * Whether a seek must go through the server: only when something is converted or burned in, since
 * the server must start the conversion again there. Direct play and copied streams seek locally.
 */
export function seekNeedsServer(session: Session): boolean {
  const d = session.presentation.decision;
  return [d.video, d.audio, d.subtitles].some(x => x?.action === 'transcode' || x?.action === 'burn');
}

const LOST_SESSION_RESTART_MS = 5000;

/** How many times in a row one title starts again by itself after its session lapsed. It counts
 * anew once a restart has played, or has at least lasted, long enough to show that it worked. Two
 * players that keep taking a stream from each other, or a server that keeps losing the session,
 * end in a message with Retry, never in a loop. */
const MAX_LAPSED_RESTARTS = 3;
const RESTART_PLAYED_MS = 30_000;
const RESTART_LASTED_MS = 5 * 60_000;

/** The longest a stop waits for the last progress report. The stop carries the same position, so a
 * server that is out of reach must not keep it from the outbox while the report times out. */
const FINAL_REPORT_WAIT_MS = 1000;

/** The original file's own tracks a presentation shows: the server names an in-file track by its
 * place among the file's video, audio and subtitle streams (API.md, playback-options); a subtitle
 * the device draws from the file is one of them, and none at all reads as off. */
function fileTracks(p: Session['presentation']): Readonly<{audio?: number; subtitle?: number}> {
  const stream = (id?: string) => id !== undefined && /^\d{1,5}$/.test(id) ? Number(id) : undefined;
  const audio = stream(p.audioTrackId);
  const subtitle = !p.subtitle ? -1 : p.subtitle.delivery === 'device' ? stream(p.subtitle.trackId) : undefined;
  return Object.freeze({...(audio !== undefined ? {audio} : {}), ...(subtitle !== undefined ? {subtitle} : {})});
}

/** A session's version, audio and subtitles as a start asks for them. The server names the tracks
 * it chose however the stream is delivered, so they survive a repackaged or converted one too. */
function tracksInForce({versionId, discTitle, presentation: {audioTrackId, subtitle}}: Session): Pick<StartOptions, 'versionId' | 'audio' | 'subtitles'> {
  if (discTitle) return {};
  return {...(versionId !== undefined ? {versionId} : {}), ...(audioTrackId !== undefined ? {audio: {trackId: audioTrackId}} : {}), subtitles: {trackId: subtitle?.trackId ?? null}};
}

export class PlaybackSessionController {
  private readonly client: SessionsClient;
  private readonly player: MediaPlayer;
  private readonly gate = new GenerationGate();
  private readonly key: () => string;
  private readonly timers: Timers;
  private readonly reporterOptions: ControllerOptions['reporter'];
  private readonly onServerEnded?: (session: Session, end: SessionEnd) => void;
  private readonly onLeaseExpired?: (session: Session, positionMs: number) => void;
  private readonly serverSeek: (session: Session) => boolean;
  private readonly wantsPlaying?: () => boolean;
  private reporter?: ProgressReporter;
  /** The session `reporter` reports for. */
  private reporterSession?: string;
  private state: ControllerSnapshot = Object.freeze({phase: 'idle', changing: false});
  private listeners = new Set<() => void>();
  private offPlayer: () => void;
  private startToken = 0;
  private disposed = false;
  private updateSerial = 0;
  private changeChain: Promise<unknown> = Promise.resolve();
  private changeSerial = 0;
  private leaseAtRisk = false;
  /** When playback was last restarted because the server no longer knew the session. */
  private lostRestartAt = -Infinity;
  /** One title's automatic restarts in a row, and when the last was. */
  private restarts: Readonly<{title: string; count: number; at: number}> = {title: '', count: 0, at: 0};
  private lastStart?: {target: StartTarget; options: StartOptions};
  /** Where the player last was while it played, paused or buffered: a failed element reports 0. */
  private heardMs?: number;
  private heardAt?: number;
  private carriedFor?: number;

  constructor(o: ControllerOptions) {
    this.client = new SessionsClient(o.http, o.timers);
    this.player = o.player;
    this.key = o.key ?? (() => idempotencyKey());
    this.timers = o.timers ?? {};
    this.reporterOptions = o.reporter;
    this.onServerEnded = o.onServerEnded;
    this.onLeaseExpired = o.onLeaseExpired;
    this.serverSeek = o.serverSeek ?? seekNeedsServer;
    this.wantsPlaying = o.wantsPlaying;
    this.offPlayer = o.player.onEvent(e => this.playerEvent(e));
  }

  getSnapshot = (): ControllerSnapshot => this.state;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private publish(p: Partial<ControllerSnapshot>) {
    if (p.session && (p.session.id !== this.state.session?.id || p.session.presentation !== this.state.session?.presentation)) {
      const s = p.session;
      appLog.write('info','playback','playback',{sessionId:s.id,itemId:s.itemId,versionId:s.versionId,route:s.playbackInfo?.route,
        engine:s.presentation.engine,codec:s.playbackInfo?.delivered.audio?.codec ?? s.observedPlayback?.audio?.codec ?? s.presentation.decision.audio?.to,state:s.state});
    }
    if (p.observation && p.observation.state !== this.state.observation?.state) appLog.write('info','playback',p.observation.state === 'buffering' ? 'stall' : 'playback',{state:p.observation.state});
    this.state = Object.freeze({...this.state, ...p,
    ...(p.phase && p.phase !== 'preparing' ? {preparation: undefined} : {})}); for (const l of [...this.listeners]) l(); }

  /**
   * Play something. The server ends whatever this device was playing when it starts the new
   * session, so a queue advance or a version switch keeps one stream.
   */
  async start(target: StartTarget, options: StartOptions = {}, signal?: AbortSignal,
    context: Pick<StartContext, 'isCurrent' | 'capturePreparing' | 'onPreparing'> = {}): Promise<Session | undefined> {
    if (this.disposed || signal?.aborted) return undefined;
    const before = this.startToken;
    const originalCurrent = context.isCurrent, capturePreparing = context.capturePreparing, onPreparing = context.onPreparing;
    const admitted = () => {try {return (originalCurrent ? originalCurrent() === true : true) && !signal?.aborted;} catch {return false;}};
    // Even a currentness callback may reenter; it cannot let this older invocation
    // claim over the successor. Claim before touching request getters or publishing.
    if (!admitted() || this.disposed || before !== this.startToken) return undefined;
    const token = ++this.startToken;
    if (this.state.preparation) {
      this.publish({preparation: undefined});
      if (!admitted() || token !== this.startToken || this.disposed) return undefined;
    }
    const originalTarget: StartTarget = cloneAndFreezeWire(target);
    const originalOptions: StartOptions = cloneAndFreezeWire(options);
    if (!admitted() || token !== this.startToken || this.disposed) return undefined;
    const body: StartOptions = originalOptions;
    this.lastStart = {target: originalTarget, options: originalOptions};
    this.publish({phase: 'starting', error: undefined, ended: undefined, changing: false});
    try {
      const session = await this.client.start(originalTarget, body, this.key(), {signal,
        isCurrent: () => admitted() && token === this.startToken && !this.disposed,
        onPreparing: (wait, preparation) => {
          if (admitted() && token === this.startToken && !this.disposed) this.publish({phase: 'preparing', preparation});
          if (admitted() && token === this.startToken && !this.disposed) onPreparing?.(wait, preparation);
        },
        capturePreparing});
      if (!admitted() || token !== this.startToken || this.disposed) {
        if (token === this.startToken && !this.disposed) {
          this.retireReporter();
          this.publish({preparation: undefined});
        }
        // The request may have created a session even though its caller moved on.
        if (this.state.session?.id !== session.id || this.disposed) await this.client.stop(session.id);
        return undefined;
      }
      this.retireReporter();
      this.gate.reset();
      this.heardMs = undefined; this.heardAt = undefined;
      this.carriedFor = undefined;
      this.state = Object.freeze({...this.state, observation: undefined});
      this.leaseAtRisk = false;
      this.adopt(session, originalOptions.state !== 'paused');
      return session;
    } catch (e) {
      const current = admitted();
      if (token === this.startToken && !this.disposed) {
        this.retireReporter();
        this.publish(current ? {phase: 'error', error: e as Error} : {preparation: undefined});
      }
      throw e;
    }
  }

  /**
   * Take over a session another request made: a queue create or advance that started it, a
   * committed transfer. A different session replaces the current one here (the server already
   * replaced it); the same session with a newer generation loads that presentation.
   * `startPositionMs` overrides the presentation's (an explicit position the viewer chose).
   */
  attach(session: Session, options: Readonly<{autoplay?: boolean; startPositionMs?: number}> = {}): void {
    if (this.disposed) return;
    if (this.state.session?.id !== session.id) {
      this.startToken++;
      this.retireReporter();
      this.gate.reset();
      this.heardMs = undefined; this.heardAt = undefined;
      this.leaseAtRisk = false;
      this.carriedFor = undefined;
      this.state = Object.freeze({...this.state, observation: undefined, error: undefined, ended: undefined, changing: false});
    }
    this.adopt(session, options.autoplay ?? this.autoplay(session), options.startPositionMs);
  }

  /** Let go of the session without ending it on the server (it was replaced or retired there, or
   * its owner stops it separately). Nothing more is reported for it. */
  detach(): void {
    this.startToken++;
    this.retireReporter();
    this.gate.reset();
    this.heardMs = undefined; this.heardAt = undefined;
    this.leaseAtRisk = false;
    this.publish({phase: 'idle', session: undefined, observation: undefined, error: undefined, ended: undefined, changing: false});
  }

  /**
   * Detach the controller immediately so the UI/player slot is released, while flushing any
   * pending progress report and capturing the signed stop payload (`progressToken`, `positionMs`,
   * `observedAt`, `playClockMs`) for the asynchronous `DELETE /v1/playback/sessions/{id}` that follows.
   */
  detachForStop(): CapturedFinalStop | undefined {
    const session = this.state.session;
    if (!session) { this.detach(); return undefined; }
    const at = this.heardMs;
    const now = this.timers.now ?? Date.now, observedAt = this.heardAt ?? now();
    const reporter = this.reporter;
    this.reporter = undefined;
    const playClockMs = reporter?.snapshot().playClockMs ?? 0;
    const finalFlush = this.finalReport(reporter);
    this.startToken++;
    this.gate.reset();
    this.heardMs = undefined; this.heardAt = undefined;
    this.leaseAtRisk = false;
    this.publish({phase: 'idle', session: undefined, observation: undefined, error: undefined, ended: undefined, changing: false});
    return Object.freeze({
      sessionId: session.id,
      finalFlush,
      finalPayload: (fallbackPositionMs?: number) => {
        const positionMs = at ?? fallbackPositionMs;
        if (session.progressToken && positionMs !== undefined) {
          return {progressToken: session.progressToken, positionMs, madeAgoMs: Math.max(0, Math.round(now() - observedAt)), playClockMs};
        }
        return positionMs;
      },
    });
  }

  /** Reload the current presentation after a renderer handoff. The host must retire
   * the old renderer first; the same session keeps its reporter. */
  reloadMedia(options: Readonly<{autoplay?: boolean; startPositionMs?: number}> = {}): void {
    const session = this.state.session;
    if (this.disposed || this.state.phase !== 'active' || !session) return;
    this.loadMedia(session, options.autoplay ?? this.autoplay(session), options.startPositionMs ?? this.state.observation?.positionMs);
  }

  private autoplay(session: Session): boolean {
    return this.wantsPlaying ? this.wantsPlaying() : session.state !== 'paused';
  }

  /** Adopt a server session (a start, a change, a re-read): load a new presentation's address. */
  private adopt(session: Session, autoplay?: boolean, startPositionMs?: number) {
    if (this.disposed || (this.gate.value !== undefined && session.presentation.generation < this.gate.value)) return;
    if (session.state === 'ended') { this.publish({session}); void this.serverEnded(session.end ?? {reason: 'stopped'}); return; }
    const fresh = this.gate.advance(session.presentation.generation);
    const held = this.reporter?.snapshot();
    if (!held || held.stopped) {
      this.reporter = this.newReporter(session, this.reporterSession === session.id ? held?.playClockMs : undefined);
      this.reporterSession = session.id;
    }
    this.publish({session, phase: 'active', ended: undefined, error: undefined});
    if (!fresh) return;
    this.reporter?.setGeneration(session.presentation.generation);
    this.loadMedia(session, autoplay ?? this.autoplay(session), startPositionMs);
  }

  private loadMedia(session: Session, autoplay: boolean, startPositionMs?: number) {
    if (this.disposed || this.state.session !== session || this.state.phase !== 'active') return;
    this.player.load({
      url: session.presentation.url, generation: session.presentation.generation, mode: session.presentation.mode,
      startPositionMs: startPositionMs !== undefined ? Math.max(0, Math.round(startPositionMs)) : session.presentation.startPositionMs, subtitles: session.presentation.subtitles, autoplay,
      sessionId: session.id, ...(session.itemId ? {itemId: session.itemId} : {}), engine: session.presentation.engine,
      ...(session.presentation.route === 'original' ? {fileTracks: fileTracks(session.presentation)} : {}),
      ...(session.presentation.bitrateKbps ? {bitrateKbps: session.presentation.bitrateKbps} : {}),
    });
  }

  private newReporter(session: Session, playClockMs?: number): ProgressReporter {
    const sessionId = session.id;
    const reporter = new ProgressReporter({
      ...this.reporterOptions,
      ...(playClockMs !== undefined ? {playClockMs} : {}),
      everyMs: session.lease.reportEveryMs,
      now: this.timers.now, setTimer: this.timers.setTimer, clearTimer: this.timers.clearTimer,
      send: report => this.client.progress(sessionId, report),
      onLeaseRisk: () => { if (this.reporter === reporter && this.state.session?.id === sessionId && this.state.phase === 'active') this.leaseAtRisk = true; },
      onEnded: () => { if (this.reporter === reporter && this.state.session?.id === sessionId && this.state.phase === 'active') void this.serverEnded(); },
      onRefused: error => { if (this.reporter === reporter && this.state.session?.id === sessionId && this.state.phase === 'active') this.serverRefused(session, error); },
      onStreamReplaced: () => { if (this.reporter === reporter && this.state.session?.id === sessionId && this.state.phase === 'active') void this.sessionUpdated(sessionId); },
      // The server moved the session to another way of playing (a failure it planned around):
      // read it again and load the new address.
      onNewer: () => { if (this.reporter === reporter && this.state.session?.id === sessionId && this.state.phase === 'active') void this.sessionUpdated(sessionId); },
    });
    return reporter;
  }

  /** Permanent policy/client refusal on progress (e.g. 403 account_unavailable, 403 policy_*):
   * stop immediately and surface the server's exact reason with zero lease-expiry restart loop. */
  private serverRefused(session: Session, error: unknown) {
    this.retireReporter();
    this.releaseMedia();
    const end: SessionEnd = error instanceof PlaybackApiError
      ? Object.freeze({reason: error.code, code: error.code, ...(error.serverMessage ? {message: error.serverMessage} : {})})
      : Object.freeze({reason: 'refused'});
    this.publish({phase: 'ended', ended: end, error: error instanceof Error ? error : new Error(String(error))});
    this.onServerEnded?.(session, end);
  }

  /** Sends the last reading and ends the reporter once it is answered, or has had its time. */
  private finalReport(reporter: ProgressReporter | undefined): Promise<void> {
    if (!reporter) return Promise.resolve();
    const setTimer = this.timers.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clearTimer = this.timers.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    return new Promise<void>(resolve => {
      const timer = setTimer(() => done(), FINAL_REPORT_WAIT_MS);
      const done = () => { clearTimer(timer); reporter.stop(); resolve(); };
      void reporter.flush().then(done, done);
    });
  }

  /** The session is over and its media addresses with it. An engine left holding one asks for it
   * again and again, each time refused, for as long as the player stays open. */
  private releaseMedia() {
    if (this.player.unload) this.player.unload(); else this.player.pause();
  }

  private retireReporter() {
    this.reporter?.stop();
    this.reporter = undefined;
  }

  /** Checks the server session after a media 401/403/404/410 (`stream_gone`) so an admin stop,
   * stream-limit eviction, or removed access ends playback instead of being undone by a restart,
   * and a superseded grant (`410 stream_replaced`) adopts the newer generation in place. */
  async checkStreamGone(sessionId: string): Promise<'lapsed' | 'final' | 'refreshed'> {
    if (this.disposed || this.state.session?.id !== sessionId) return 'final';
    const state = await this.client.get(sessionId).then(
      s => ({session: s, end: s.end}),
      () => ({session: undefined, end: undefined}),
    );
    if (this.disposed || this.state.session?.id !== sessionId) return 'final';
    if (state.end && state.end.reason !== 'lease_expired') {
      await this.serverEnded(state.end);
      return 'final';
    }
    if (state.session && state.session.state !== 'ended' && state.session.presentation.generation > (this.gate.value ?? 0)) {
      this.adopt(state.session, this.autoplay(state.session));
      return 'refreshed';
    }
    return 'lapsed';
  }

  /** The server ended our session. Why comes with the event, or from re-reading the session. */
  private async serverEnded(end?: SessionEnd) {
    const session = this.state.session;
    const token = this.startToken;
    const playedMs = this.reporter?.snapshot().playClockMs ?? 0;
    this.retireReporter();
    let lost = false;
    if (!end && session) {
      end = await this.client.get(session.id).then(
        s => s.end,
        e => {
          if (e instanceof PlaybackApiError && e.status === 403) {
            return Object.freeze({reason: e.code, code: e.code, ...(e.serverMessage ? {message: e.serverMessage} : {})});
          }
          // 404/410 means the server forgot the session; a network error or 408/429/5xx while
          // verifying a progress 404/410 is transient — treat as lapsed, never silent 'stopped'.
          lost = true;
          return undefined;
        },
      );
    }
    if (this.disposed || token !== this.startToken || (session && this.state.session?.id !== session.id)) return; // replaced while its end was read
    // A session the server no longer knows (it restarted, or the session ran out while this
    // device was silent) starts again where it was, quietly. An administrator's stop, removed
    // access or a stop from another device is final. A server that keeps forgetting the session
    // gets one restart every few seconds, not a loop.
    const now = this.timers.now?.() ?? Date.now();
    if (lost && now - this.lostRestartAt < LOST_SESSION_RESTART_MS) lost = false;
    else if (lost) this.lostRestartAt = now;
    let lapsed = end ? end.reason === 'lease_expired' : this.leaseAtRisk || lost;
    if (lapsed && session) {
      const title = session.itemId ?? session.id;
      const again = this.restarts.title === title && playedMs < RESTART_PLAYED_MS && now - this.restarts.at < RESTART_LASTED_MS;
      const count = again ? this.restarts.count + 1 : 1;
      this.restarts = {title, count, at: now};
      if (count > MAX_LAPSED_RESTARTS) { lapsed = false; end = {reason: 'lease_expired'}; }
    }
    if (lapsed && session) {
      const at = this.heardMs ?? session.presentation.startPositionMs;
      this.leaseAtRisk = false;
      if (this.onLeaseExpired) { this.onLeaseExpired(session, at); return; }
      if (this.lastStart && 'itemId' in this.lastStart.target) {
        // Start again where we were, with the version and tracks in force now and not the ones
        // the title was opened with.
        await this.start(this.lastStart.target, {...this.lastStart.options, ...tracksInForce(session), startPositionMs: at, startFrom: undefined}).catch(() => {});
        return;
      }
    }
    const reason = end ?? {reason: 'stopped'};
    // A title that played out keeps its last frame; anything else has no media left to ask for.
    if (reason.reason === 'completed' || reason.reason === 'ended') this.player.pause(); else this.releaseMedia();
    this.publish({phase: 'ended', ended: reason});
    if (session) this.onServerEnded?.(session, reason);
  }

  /**
   * A reading from an engine the port does not carry (the web's own music decoder plays while
   * the media element is idle). It is tagged with the generation in force and reported like the
   * port's own readings.
   */
  observe(reading: Readonly<{state: PlayerObservation['state']; positionMs: number; rate?: number; volume?: number; muted?: boolean}>, cause: 'time' | 'state' | 'seeked' = 'time'): void {
    const generation = this.gate.value;
    if (generation === undefined || !this.state.session || this.state.phase === 'ended') return;
    const o: PlayerObservation = Object.freeze({generation, state: reading.state, positionMs: Math.max(0, Math.round(reading.positionMs)), rate: reading.rate ?? 1, ...(reading.volume !== undefined ? {volume: reading.volume} : {}), ...(reading.muted !== undefined ? {muted: reading.muted} : {})});
    if (o.state === 'playing' || o.state === 'paused' || o.state === 'ended' || (o.state === 'buffering' && (o.positionMs > 0 || this.heardMs !== undefined))) {this.heardMs = o.positionMs; this.heardAt = (this.timers.now ?? Date.now)();}
    this.publish({observation: o});
    this.reporter?.observe(o, cause);
  }

  /**
   * The title played to its end: resolves once the server has that report (the queue advances
   * only after it), rejects when it could not be delivered. A session the server already ended
   * counts as delivered.
   */
  async confirmEnded(): Promise<void> {
    const reporter = this.reporter;
    if (!reporter) return;
    await reporter.flush();
    const t = reporter.snapshot();
    if (t.lastAccepted !== 'ended' && !t.stopped) throw new PlaybackApiError(503, 'timeline_unconfirmed', 'same_request');
  }


  /** Send the newest reading now (the page is being hidden or closed). */
  flush(): Promise<void> { return this.reporter?.flush() ?? Promise.resolve(); }

  /** Hand this session's progress to a native owner: this controller stops reporting it. */
  handOverObserver(sessionId: string): string | undefined {
    if (this.state.session?.id === sessionId) this.retireReporter();
    return undefined;
  }

  private playerEvent(e: PlayerEvent) {
    const o = e.observation;
    if (!this.gate.accepts(o.generation)) return;
    if (o.state === 'playing' || o.state === 'paused' || o.state === 'ended' || (o.state === 'buffering' && (o.positionMs > 0 || this.heardMs !== undefined))) {this.heardMs = o.positionMs; this.heardAt = (this.timers.now ?? Date.now)();}
    this.publish({observation: o});
    if (e.type === 'error') { appLog.write('error','playback','error',{code:e.code,sessionId:this.state.session?.id}); this.reporter?.failed(o.generation); return; }
    // PiP or AirPlay can't show an overlay the app draws: ask for the same track in the manifest,
    // which the system renders wherever the picture is (Plan §8.3). Once per generation.
    if (o.subtitlesCarried === false && o.subtitleTrackId && this.carriedFor !== o.generation) {
      this.carriedFor = o.generation;
      void this.change({subtitles: {trackId: o.subtitleTrackId, delivery: 'embeddedClient'}}).catch(() => {});
    }
    this.reporter?.observe(o, e.type === 'time' ? 'time' : e.type === 'seeked' ? 'seeked' : 'state');
  }

  /** Send a change. Changes are sent one after another, so the newest intent is the one that lands. */
  change(change: SessionChange, context?: SessionChangeContext): Promise<Session | undefined> {
    try {requireSessionChangeCurrent(context);} catch (error) {return Promise.reject(error);}
    if (change.failure?.generation !== undefined && this.gate.value !== undefined && change.failure.generation !== this.gate.value) {
      return Promise.resolve(undefined);
    }
    const token = this.startToken, sessionId = this.state.session?.id;
    const holds = () => !this.disposed && token === this.startToken && sessionId === this.state.session?.id && this.state.phase === 'active';
    const owns = () => holds() && (!context || serial === this.changeSerial && sessionChangeCurrent(context));
    const check = () => {if (!owns()) throw abortError('Playback change retired');};
    // A change that re-plans carries where the player is, so the new presentation starts there
    // and not at the last report (which can be a report interval old).
    const at = this.heardMs ?? this.state.session?.presentation.startPositionMs;
    if (replans(change) && change.positionMs === undefined && change.seek === undefined && at !== undefined) change = {...change, positionMs: Math.max(0, Math.round(at))};
    const serial = ++this.changeSerial;
    const run = async (): Promise<Session | undefined> => {
      const session = this.state.session;
      try {
        if (!session || !owns()) {if (context) check();return undefined;}
        if (change.failure?.generation !== undefined && this.gate.value !== undefined && change.failure.generation !== this.gate.value) {
          return undefined;
        }
        this.publish({changing: true});
        const updated = await this.client.patch(session.id, change, context?.signal);
        if (!owns()) {if (context) check();return undefined;} // replaced meanwhile
        if (context && (updated.id !== session.id || updated.presentation.generation < (this.state.session?.presentation.generation ?? 0))) throw new Error('Playback session changed during replan');
        if (context?.recoverEnded === false && updated.state === 'ended') throw new PlaybackApiError(410, 'session_ended', 'never');
        // The old stream kept playing while the server prepared the new one: the new one starts
        // where the picture is now, not where it was when the change was asked for.
        const now = this.player.observe();
        const resume = !change.seek && this.gate.accepts(now.generation) && now.state !== 'idle' && now.state !== 'error' && !(now.state === 'buffering' && now.positionMs === 0 && (this.heardMs ?? updated.presentation.startPositionMs) > 0) ? now.positionMs : undefined;
        this.adopt(updated, undefined, resume);
        return updated;
      } catch (e) {
        if (!owns()) {if (context) check();return undefined;}
        if (e instanceof PlaybackApiError && e.status === 410 && e.code === 'stream_replaced') {
          if (session) void this.sessionUpdated(session.id);
          if (change.failure !== undefined) throw e;
          return undefined;
        }
        if (context?.recoverEnded !== false && e instanceof PlaybackApiError && (e.status === 404 || e.status === 410)) {
          void this.serverEnded();
          if (change.failure !== undefined) throw e;
          return undefined;
        }
        this.publish({error: e as Error});
        throw e;
      } finally {
        if (holds() && serial === this.changeSerial) this.publish({changing: false});
      }
    };
    const p = this.changeChain.then(run, run);
    this.changeChain = p.catch(() => {});
    return p;
  }

  play() { this.player.play(); }
  pause() { this.player.pause(); }
  setRate(rate: number) { this.player.setRate(Math.max(0.25, Math.min(4, rate))); }

  /** Seek locally when bytes are direct or copied; through the server when it must re-produce. */
  seek(positionMs: number): Promise<unknown> | void {
    const session = this.state.session;
    if (!session) return;
    if (this.serverSeek(session)) return this.change({seek: {positionMs: Math.max(0, Math.round(positionMs)), id: this.key()}});
    this.player.seek(Math.max(0, positionMs));
  }

  /**
   * Subtitles already offered as a sidecar switch locally; others need the server (new generation).
   * A local switch is reported at once (`subtitleTrackId` in the timeline, spec §17).
   */
  setSubtitles(trackId: string | null): Promise<unknown> | void {
    const session = this.state.session;
    if (!session) return;
    // A track drawn by the engine or burned into the picture is the server's to turn off.
    const serverOwned = session.presentation.subtitle !== undefined && session.presentation.subtitle.delivery !== 'sidecar';
    if (!serverOwned && (trackId === null || session.presentation.subtitles.some(s => s.trackId === trackId))) {
      this.player.selectSidecarSubtitle(trackId);
      const o = this.player.observe();
      if (this.gate.accepts(o.generation)) { this.publish({observation: o}); this.reporter?.observe(o, 'state'); }
      return;
    }
    return this.change({subtitles: {trackId}});
  }

  setAudio(trackId: string) { return this.change({audio: {trackId}}); }
  /** Choose a quality for this session. */
  setQuality(quality: QualityRequest) { return this.change({quality}); }
  /** Automatic quality: move one ladder step down or up from where the session is. */
  stepQuality(direction: 'down' | 'up') { return this.change({quality: {mode: 'automatic', step: direction}}); }
  setVersion(versionId: string) { return this.change({versionId}); }
  /** The engine could not play this presentation: the server re-plans the same session, at the
   * current position, another way (possibly with the other engine). Rejects with `unsupported_media`
   * when there is no other way. */
  playerFailed(code: PlayerFailureCode, detail = '', generation = this.gate.value) {
    return this.change({
      failure: {
        code,
        detail: detail.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500),
        ...(generation !== undefined ? {generation} : {}),
      },
    });
  }

  /** Skips a marker (an intro, the credits): a seek to its end. */
  skip(marker: Readonly<{id: string; endMs: number}>, _mode: 'automatic' | 'manual' = 'manual') {
    return this.seek(marker.endMs);
  }

  /** Our session changed on the server (a progress answer named a later presentation, or the
   * owner was told): an end with its reason is taken as is; otherwise the session is read again. */
  async sessionUpdated(sessionId: string, _revision?: string, data?: unknown, recovery?: {signal?: AbortSignal; strict?: boolean}): Promise<void> {
    const session = this.state.session;
    if (recovery?.signal?.aborted || this.disposed || !session || session.id !== sessionId || this.state.phase !== 'active') return;
    const token = this.startToken, serial = ++this.updateSerial;
    const owns = () => !recovery?.signal?.aborted && !this.disposed && token === this.startToken && serial === this.updateSerial && this.state.session?.id === sessionId && this.state.phase === 'active';
    const end = data && typeof data === 'object' && (data as {state?: unknown}).state === 'ended' ? parseSessionEnd(data) : undefined;
    if (end) { void this.serverEnded(end); return; }
    try {
      const fresh = await this.client.get(sessionId, recovery?.signal);
      if (!owns()) return;
      if (fresh.state === 'ended') { void this.serverEnded(fresh.end ?? {reason: 'stopped'}); return; }
      if (this.state.session !== session && fresh.presentation.generation <= (this.gate.value ?? 0)) return;
      this.adopt(fresh, this.autoplay(fresh));
    } catch (e) {
      if (!owns()) return;
      if (e instanceof PlaybackApiError && (e.status === 404 || e.status === 410)) void this.serverEnded();
      else if (recovery?.strict) throw e;
    }
  }

  /** Stop playing: report the final position, end the session, pause the player. Idempotent. */
  async stop(): Promise<void> {
    const session = this.state.session;
    ++this.startToken;
    const at = this.heardMs;
    const now = this.timers.now ?? Date.now, observedAt = this.heardAt ?? now();
    const reporter = this.reporter;
    this.reporter = undefined;
    const playClockMs = reporter?.snapshot().playClockMs ?? 0;
    const finalReport = this.finalReport(reporter);
    this.player.pause();
    this.publish({phase: 'ended', changing: false});
    await finalReport;
    if (session) {
      const final = session.progressToken && at !== undefined ? {progressToken: session.progressToken, positionMs: at,
        madeAgoMs: Math.max(0, Math.round(now() - observedAt)), playClockMs} : at;
      try {await this.client.stop(session.id, final);} catch (error) {this.publish({phase:'error',error:error as Error});throw error;}
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    ++this.startToken;
    this.retireReporter();
    this.offPlayer();
    this.listeners.clear();
  }
}
