/**
 * Test-only `PlaybackApi` + `QueueSessionTransport` adapter backed directly by
 * `PlaybackSessionController` + `SessionsClient` + `toPlaybackSession`.
 */
import type {PlaybackApi, PlaybackSession} from '../../src/index.ts';
import {idempotencyKey, PlaybackApiError, type V1Http} from '../../src/playback-v1/http.ts';
import {PlaybackOptionsClient} from '../../src/playback-v1/options.ts';
import type {MediaPlayer, PlayerEvent, PlayerObservation, PlayerSource} from '../../src/playback-v1/port.ts';
import {PlaybackSessionController, SessionsClient, type SessionChange, type SessionChangeContext, type StartContext, type StartOptions, type StartTarget, type Timers} from '../../src/playback-v1/sessions.ts';
import {requireSessionChangeCurrent} from '../../src/playback-v1/change-context.ts';
import {toPlaybackSession} from '../../src/playback-v1/session-shape.ts';
import {QueueSelectionRegistrations, type QueueSelectionRegistration} from '../../src/playback-v1/selection-registration.ts';
import type {DiscTitleRef, Session, SessionEnd} from '../../src/playback-v1/types.ts';
import type {QueueSessionTransport} from '../../src/playback-v1/v1-queue-player.ts';
import {playerFailureCommand} from '../../src/player-failure-command.ts';
import type {PlayerFailureCode} from '../../src/client-profile.ts';

class StubMediaPlayer implements MediaPlayer {
  private generation = 0;
  private reading?: PlayerObservation;
  private listeners = new Set<(e: PlayerEvent) => void>();
  load(source: PlayerSource) { this.generation = source.generation; this.reading = undefined; }
  play() {}
  pause() {}
  seek() {}
  setRate() {}
  selectSidecarSubtitle() {}
  observe(): PlayerObservation {
    return this.reading ?? Object.freeze({generation: this.generation, state: 'idle' as const, positionMs: 0, rate: 1});
  }
  onEvent(fn: (e: PlayerEvent) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  dispose() { this.listeners.clear(); }
  emit(generation: number, state: PlayerObservation['state'], positionMs: number, type: 'time' | 'state' | 'seeked' = 'state') {
    const observation: PlayerObservation = Object.freeze({generation, state, positionMs, rate: state === 'playing' ? 1 : 0});
    if (generation === this.generation) this.reading = observation;
    for (const l of [...this.listeners]) l({type, observation});
  }
}

export function createControllerTransport(
  http: V1Http,
  options: {timers?: Timers; key?: () => string; now?: () => number} = {},
): PlaybackApi & QueueSessionTransport & {
  readonly controller: PlaybackSessionController;
  readonly sessions: SessionsClient;
  dispose(): void;
} {
  const timers: Timers = {...options.timers, ...(options.now ? {now: options.now} : {})};
  const player = new StubMediaPlayer();
  const sessions = new SessionsClient(http, timers);
  const optionsClient = new PlaybackOptionsClient(http);
  const keyFn = options.key ?? (() => idempotencyKey());
  const known = new Map<string, Session>();
  const registrations = new QueueSelectionRegistrations();
  const adoptions = new WeakMap<PlaybackSession, {id: string; registration: QueueSelectionRegistration}>();
  const retired = new Set<string>();
  const changedListeners = new Set<(s: Session) => void>();
  const endedListeners = new Set<(id: string, end: SessionEnd) => void>();

  const controller = new PlaybackSessionController({
    http, player, timers, key: keyFn,
    onServerEnded: (s, end) => {
      if (retired.has(s.id)) return;
      known.delete(s.id);
      registrations.changed(s.id);
      for (const l of [...endedListeners]) l(s.id, end);
    },
  });

  const capture = (id: string): QueueSelectionRegistration => {
    const original = known.get(id);
    const unowned = () => known.get(id) === original;
    return registrations.capture(id, unowned, () => {
      if (!unowned()) return false;
      registrations.changed(id);
      if (original) {
        known.delete(id);
        if (controller.getSnapshot().session?.id === id) controller.detach();
      }
      return true;
    });
  };

  const duration = async (itemId: string, versionId?: string, signal?: AbortSignal, discTitle?: DiscTitleRef): Promise<number> => {
    if (!itemId) return 0;
    try {
      const o = await optionsClient.options(itemId, discTitle ? {versionId, discTitle} : {}, signal);
      const v = o.versions.find(x => x.id === (versionId ?? o.preferred?.versionId)) ?? (discTitle ? undefined : o.versions[0]);
      return v ? v.durationMs / 1000 : 0;
    } catch { return 0; }
  };

  const adopt = (session: Session, durationSeconds: number): PlaybackSession => {
    known.set(session.id, session);
    registrations.changed(session.id);
    const playback = toPlaybackSession(session, durationSeconds);
    adoptions.set(playback, {id: session.id, registration: capture(session.id)});
    controller.attach(session);
    return playback;
  };

  const start = async (
    target: StartTarget,
    opts: StartOptions,
    key: string = keyFn(),
    durationSeconds?: number,
    signal?: AbortSignal,
    context: Pick<StartContext, 'isCurrent' | 'capturePreparing' | 'onPreparing'> = {},
  ): Promise<{session: Session; playback: PlaybackSession}> => {
    const session = await sessions.start(target, opts, key, {...context, signal});
    const secs = session.discTitle
      ? await duration(session.itemId ?? '', session.versionId, signal, session.discTitle)
      : durationSeconds ?? await duration(session.itemId ?? '', session.versionId, signal);
    return {session, playback: adopt(session, secs)};
  };

  return {
    controller,
    sessions,
    duration,
    start,
    adopt,
    async change(id: string, change: SessionChange, durationSeconds: number, context?: SessionChangeContext) {
      requireSessionChangeCurrent(context);
      if (controller.getSnapshot().session?.id !== id) throw new PlaybackApiError(410, 'session_ended', 'never');
      const updated = await controller.change(change, context);
      requireSessionChangeCurrent(context);
      if (!updated) throw new PlaybackApiError(410, 'session_ended', 'never');
      known.set(updated.id, updated);
      return {session: updated, playback: toPlaybackSession(updated, durationSeconds)};
    },
    createPlayback: (itemId: string, requestId: string, signal?: AbortSignal) =>
      start({itemId}, {startFrom: 'resume', state: 'playing'}, requestId, undefined, signal).then(r => r.playback),
    async stopPlayback(id: string, signal?: AbortSignal) {
      if (controller.getSnapshot().session?.id === id && controller.getSnapshot().phase !== 'ended') {
        await controller.stop();
        controller.detach();
      } else if (!retired.has(id)) {
        await sessions.stop(id, undefined, signal);
      }
      known.delete(id);
      registrations.changed(id);
    },
    async progressPlayback(id: string, payload: {generation: number; sequence: number; positionSeconds: number; state: 'playing' | 'paused' | 'ended'}) {
      if (retired.has(id) || controller.getSnapshot().session?.id !== id) return;
      player.emit(payload.generation, payload.state, Math.max(0, Math.round(payload.positionSeconds * 1000)), 'state');
      if (payload.state === 'ended') await controller.confirmEnded();
    },
    reportPlayerFailure(sessionId: string, code: PlayerFailureCode, detail: string, positionSeconds: number, generation?: number) {
      return playerFailureCommand({
        current: () => controller.getSnapshot().session?.id,
        change: (failure, positionMs) => controller.change({failure, positionMs}),
        retain: s => { known.set(s.id, s); return s; },
        changed: s => { for (const l of [...changedListeners]) l(s); },
        playback: s => toPlaybackSession(s, 0),
      }, {sessionId, code, detail, positionSeconds, generation});
    },
    onSessionChanged(l: (s: Session) => void) { changedListeners.add(l); return () => { changedListeners.delete(l); }; },
    onServerEnded(l: (id: string, end: SessionEnd) => void) { endedListeners.add(l); return () => { endedListeners.delete(l); }; },
    retire(id: string) { retired.add(id); known.delete(id); registrations.changed(id); if (controller.getSnapshot().session?.id === id) controller.detach(); },
    forget(id: string) { known.delete(id); registrations.changed(id); if (controller.getSnapshot().session?.id === id) controller.detach(); },
    selectionRegistration(id: string, adopted?: PlaybackSession) {
      if (adopted) { const own = adoptions.get(adopted); return own?.id === id ? own.registration : undefined; }
      return known.has(id) ? undefined : capture(id);
    },
    handOverObserver: (id: string) => controller.handOverObserver(id),
    dispose() { controller.dispose(); },
  };
}
