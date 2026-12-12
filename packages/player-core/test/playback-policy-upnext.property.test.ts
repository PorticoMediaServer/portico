import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaybackPolicy,
  type Attention,
  type PolicyCommand,
  type PolicyFrame,
} from '../src/playback-policy.ts';
import {
  activeSegment,
  closingKind,
  followedByScene,
  SKIP_LEAD_SECONDS,
  skipTarget,
  UNDO_SECONDS,
  type SkipMode,
} from '../src/segment-skip.ts';
import {parseSegmentMarkers, type SegmentMarker, type SegmentMarkerKind} from '../src/segment-markers.ts';
import {upNextCountdown, upNextOffer} from '../src/up-next.ts';
import type {QueuePostPlay} from '../src/post-play.ts';
import {sameFence, type QueuePlaybackFence} from '../src/identity.ts';
import {PlayerQueue} from '../src/queue-model.ts';
import type {QueueScope} from '../src/queues.ts';
import {AutomaticQuality, offeredQualities} from '../src/choices.ts';
import {forAll, runModel, type Rng} from '../../client-core/test/_property-harness.ts';

const BASE_SCOPE: QueueScope = {
  serverId: 'srv-1',
  authority: 'local',
  accountId: 'acct-1',
  profileId: 'prof-1',
  controllerId: 'ctrl-1',
  controllerEpoch: '1',
  commandLaneId: 'lane-1',
};

function makeFence(sessionNum: number, generation = 1): QueuePlaybackFence {
  return {
    kind: 'queue',
    playback: {scope: BASE_SCOPE, run: 1},
    sessionId: `sess-${sessionNum}`,
    itemId: `item-${sessionNum}`,
    sourceId: `src-${sessionNum}`,
    entryId: `entry-${sessionNum}.1`,
    generation,
  };
}

const MARKER_KINDS: readonly SegmentMarkerKind[] = ['intro', 'recap', 'credits', 'commercial', 'outro'];
const SKIP_MODES: readonly SkipMode[] = ['ask', 'auto', 'off'];
const ATTENTIONS: readonly (Attention | undefined)[] = [
  undefined,
  'still-watching',
  'playback-error',
  'owner-stopped',
  'host-only',
];

function generateMarkers(rng: Rng, duration: number, nonOverlapping: boolean): SegmentMarker[] {
  const count = rng.int(0, 6);
  const markers: SegmentMarker[] = [];
  let cursor = rng.float(0, Math.min(20, duration * 0.1));
  for (let i = 0; i < count; i++) {
    if (cursor >= duration - 2) break;
    const start = nonOverlapping
      ? Math.min(duration - 2, Number((cursor + rng.float(0, Math.max(0.5, duration * 0.12))).toFixed(2)))
      : Math.min(duration - 2, Number((cursor + rng.float(0, Math.max(0.5, duration * 0.15))).toFixed(2)));
    const maxLen = Math.max(0.6, Math.min(180, duration - start));
    const len = Number(rng.float(0.6, maxLen).toFixed(2));
    const end = Math.min(duration, Number((start + len).toFixed(2)));
    if (end <= start) break;
    const inSecondHalf = start >= duration / 2;
    const kind: SegmentMarkerKind = inSecondHalf && rng.bool(0.65)
      ? rng.pick(['credits', 'outro'])
      : rng.pick(['intro', 'recap', 'commercial', 'credits', 'outro']);
    markers.push({
      id: `m-${i}`,
      kind,
      startSeconds: start,
      endSeconds: end,
      automaticSafe: rng.bool(0.6),
    });
    cursor = nonOverlapping ? end : start;
  }
  return markers;
}

function generatePostPlay(rng: Rng, nextId: string): QueuePostPlay | null {
  if (rng.bool(0.15)) return null;
  const available = rng.bool(0.75);
  return {
    nextEntryId: available ? nextId : rng.bool(0.5) ? null : nextId,
    available,
    reason: available ? 'ready' : rng.pick(['end', 'unavailable']),
    countdownSeconds: rng.pick([0, 5, 10, 15] as const),
    autoplay: rng.bool(0.7),
    passoutCheckDue: rng.bool(0.2),
    automaticAdvances: rng.int(0, 5),
    startDuringCredits: rng.bool(0.45),
  };
}

type PolicyCmd =
  | Readonly<{type: 'begin'; sameSession: boolean; duration: number; markers: readonly SegmentMarker[]}>
  | Readonly<{
      type: 'update';
      deltaMs: number;
      positionSeconds: number;
      rate: number;
      playing: boolean;
      expanded: boolean;
      ended: boolean;
      kind: 'episode' | 'movie';
      modes: Readonly<Record<string, SkipMode>>;
      postPlay: QueuePostPlay | null;
      attention: Attention | undefined;
    }>
  | Readonly<{type: 'skip'; matchExpected: 'none' | 'active' | 'wrong'}>
  | Readonly<{type: 'dismiss'}>
  | Readonly<{type: 'undoSkip'; deltaMs: number}>
  | Readonly<{type: 'cancelAutoplay'}>
  | Readonly<{type: 'advance'; mode: 'manual' | 'still-watching'}>
  | Readonly<{type: 'staleFence'; mutateField: 'sessionId' | 'sourceId' | 'itemId' | 'entryId' | 'generation'}>
  | Readonly<{type: 'stop'}>;

interface PolicyModel {
  activeFence: QueuePlaybackFence | null;
  sessionCounter: number;
  duration: number;
  markers: readonly SegmentMarker[];
  lastNowMs: number;
  lastFrame: PolicyFrame | null;
  advanceCountForFence: number;
  autoSkippedIds: Set<string>;
  cancelledAutoplay: boolean;
  lastResultCommands: readonly PolicyCommand[];
  lastView: ReturnType<PlaybackPolicy['update']>;
  lastPromptMarkerId: string | undefined;
  lastSingleCommand: PolicyCommand | null;
}

function generatePolicyCommands(rng: Rng): readonly PolicyCmd[] {
  const initialDuration = rng.pick([30, 180, 600, 1400, 3600]);
  const initialMarkers = generateMarkers(rng, initialDuration, rng.bool(0.6));
  const cmds: PolicyCmd[] = [
    {type: 'begin', sameSession: false, duration: initialDuration, markers: initialMarkers},
  ];
  let currentDuration = initialDuration;
  let currentMarkers = initialMarkers;
  const steps = rng.int(12, 24);

  for (let i = 1; i < steps; i++) {
    const kind = rng.weighted([
      {weight: 42, value: 'update' as const},
      {weight: 10, value: 'skip' as const},
      {weight: 10, value: 'dismiss' as const},
      {weight: 8, value: 'undoSkip' as const},
      {weight: 8, value: 'advance' as const},
      {weight: 6, value: 'cancelAutoplay' as const},
      {weight: 6, value: 'begin' as const},
      {weight: 6, value: 'staleFence' as const},
      {weight: 4, value: 'stop' as const},
    ]);
    switch (kind) {
      case 'begin': {
        const sameSession = rng.bool(0.4);
        if (!sameSession) currentDuration = rng.pick([45, 600, 1400, 2400]);
        currentMarkers = generateMarkers(rng, currentDuration, rng.bool(0.6));
        cmds.push({type: 'begin', sameSession, duration: currentDuration, markers: currentMarkers});
        break;
      }
      case 'update': {
        // Occasionally pick a position inside a marker, near tail, negative PTS, or EOF overshoot.
        let pos: number;
        const posBucket = rng.int(0, 9);
        if (posBucket === 0) pos = Number(rng.float(-1.5, -0.01).toFixed(2));
        else if (posBucket === 1) pos = Number((currentDuration + rng.float(0.01, 2.5)).toFixed(2));
        else if (posBucket <= 4 && currentMarkers.length > 0) {
          const m = rng.pick(currentMarkers);
          pos = Number(rng.float(m.startSeconds, Math.max(m.startSeconds, m.endSeconds - 0.1)).toFixed(2));
        } else if (posBucket === 5) {
          pos = Math.max(0, Number((currentDuration - rng.float(0.5, 29)).toFixed(2)));
        } else {
          pos = Number(rng.float(0, currentDuration).toFixed(2));
        }
        const ended = rng.bool(0.2);
        cmds.push({
          type: 'update',
          deltaMs: rng.bool(0.12) ? -rng.int(1, 500) : rng.pick([0, 500, 1000, 3000, 6000, 10000, 16000]),
          positionSeconds: ended ? currentDuration : pos,
          rate: rng.pick([0.25, 0.5, 1, 1.5, 2, 4]),
          playing: ended ? false : rng.bool(0.8),
          expanded: rng.bool(0.75),
          ended,
          kind: rng.pick(['episode', 'movie']),
          modes: {
            intro: rng.pick(SKIP_MODES),
            recap: rng.pick(SKIP_MODES),
            credits: rng.pick(SKIP_MODES),
            commercial: rng.pick(SKIP_MODES),
            outro: rng.pick(SKIP_MODES),
          },
          postPlay: generatePostPlay(rng, `next-${i}`),
          attention: rng.bool(0.82) ? undefined : rng.pick(ATTENTIONS.slice(1)),
        });
        break;
      }
      case 'skip':
        cmds.push({type: 'skip', matchExpected: rng.pick(['none', 'active', 'wrong'])});
        break;
      case 'dismiss':
        cmds.push({type: 'dismiss'});
        break;
      case 'undoSkip':
        cmds.push({type: 'undoSkip', deltaMs: rng.pick([-100, 0, 1000, 5999, 6000, 7000])});
        break;
      case 'cancelAutoplay':
        cmds.push({type: 'cancelAutoplay'});
        break;
      case 'advance':
        cmds.push({type: 'advance', mode: rng.pick(['manual', 'still-watching'])});
        break;
      case 'staleFence':
        cmds.push({
          type: 'staleFence',
          mutateField: rng.pick(['sessionId', 'sourceId', 'itemId', 'entryId', 'generation']),
        });
        break;
      case 'stop':
        cmds.push({type: 'stop'});
        break;
    }
  }
  return cmds;
}

test('PlaybackPolicy stateful model preserves clock monotonicity, bounded timestamps, single-advance, dismiss idempotency, and fence isolation (120 sequences)', () => {
  runModel<PolicyCmd, PlaybackPolicy, PolicyModel>({
    seed: 0x91a7b011,
    runs: 120,
    generate: rng => generatePolicyCommands(rng),
    setup: () => ({
      sut: new PlaybackPolicy(),
      model: {
        activeFence: null,
        sessionCounter: 0,
        duration: 0,
        markers: [],
        lastNowMs: -1,
        lastFrame: null,
        advanceCountForFence: 0,
        autoSkippedIds: new Set(),
        cancelledAutoplay: false,
        lastResultCommands: [],
        lastView: null,
        lastPromptMarkerId: undefined,
        lastSingleCommand: null,
      },
    }),
    step: (cmd, policy, model) => {
      model.lastResultCommands = [];
      model.lastView = null;
      model.lastSingleCommand = null;

      switch (cmd.type) {
        case 'begin': {
          const fence =
            cmd.sameSession && model.activeFence
              ? model.activeFence
              : makeFence(++model.sessionCounter, 1);
          const same = model.activeFence !== null && sameFence(model.activeFence, fence);
          policy.begin(fence, cmd.markers, cmd.duration);
          model.activeFence = fence;
          model.duration = cmd.duration;
          model.markers = cmd.markers;
          if (!same) {
            model.lastNowMs = -1;
            model.lastFrame = null;
            model.lastPromptMarkerId = undefined;
            model.advanceCountForFence = 0;
            model.autoSkippedIds.clear();
            model.cancelledAutoplay = false;
          } else {
            const ids = new Set(cmd.markers.map(m => m.id));
            for (const id of [...model.autoSkippedIds]) {
              if (!ids.has(id)) model.autoSkippedIds.delete(id);
            }
          }
          break;
        }
        case 'update': {
          if (!model.activeFence) {
            const res = policy.update({
              fence: makeFence(999),
              nowMs: Math.max(0, model.lastNowMs + Math.max(0, cmd.deltaMs)),
              positionSeconds: cmd.positionSeconds,
              durationSeconds: Math.max(1, model.duration),
              rate: cmd.rate,
              playing: cmd.playing,
              expanded: cmd.expanded,
              ended: cmd.ended,
              kind: cmd.kind,
              modes: cmd.modes,
              postPlay: cmd.postPlay,
              attention: cmd.attention,
            });
            assert.equal(res, null, 'stopped policy must reject update with null');
            break;
          }
          const baseNow = model.lastNowMs < 0 ? 10_000 : model.lastNowMs;
          const nowMs = Math.max(0, baseNow + cmd.deltaMs);
          const frame: PolicyFrame = {
            fence: model.activeFence,
            nowMs,
            positionSeconds: cmd.positionSeconds,
            durationSeconds: model.duration,
            rate: cmd.rate,
            playing: cmd.playing,
            expanded: cmd.expanded,
            ended: cmd.ended,
            kind: cmd.kind,
            modes: cmd.modes,
            postPlay: cmd.postPlay,
            attention: cmd.attention,
          };
          const result = policy.update(frame);
          if (nowMs < model.lastNowMs) {
            assert.equal(result, null, 'backward clock update must return null');
          } else {
            assert.ok(result !== null, 'monotonic active-fence update must return PolicyResult');
            model.lastNowMs = nowMs;
            model.lastFrame = frame;
            model.lastView = result;
            model.lastPromptMarkerId = result.view.prompt?.kind === 'skip' ? result.view.prompt.marker.id : undefined;
            model.lastResultCommands = result.commands;
            for (const c of result.commands) {
              if (c.kind === 'advance') model.advanceCountForFence += 1;
              if (c.kind === 'seek' && c.reason === 'automatic-skip') {
                assert.equal(
                  model.autoSkippedIds.has(c.markerId),
                  false,
                  `marker ${c.markerId} auto-skipped more than once on same fence`,
                );
                model.autoSkippedIds.add(c.markerId);
              }
            }
          }
          break;
        }
        case 'skip': {
          if (!model.activeFence) {
            assert.equal(policy.skip(makeFence(999)), null);
            break;
          }
          const expectedId =
            cmd.matchExpected === 'none'
              ? undefined
              : cmd.matchExpected === 'wrong'
                ? 'non-existent-marker-id'
                : model.lastPromptMarkerId;
          const skipped = policy.skip(model.activeFence, expectedId);
          if (cmd.matchExpected === 'wrong') {
            assert.equal(skipped, null, 'mismatched expectedMarkerId must not skip');
          }
          model.lastSingleCommand = skipped;
          if (skipped?.kind === 'seek') {
            model.autoSkippedIds.add(skipped.markerId);
          }
          break;
        }
        case 'dismiss': {
          if (!model.activeFence) {
            assert.equal(policy.dismiss(makeFence(999)), false);
            break;
          }
          policy.dismiss(model.activeFence);
          // Dismiss idempotency: an immediate second dismiss without intervening update MUST return false.
          assert.equal(policy.dismiss(model.activeFence), false, 'repeat dismiss must return false');
          break;
        }
        case 'undoSkip': {
          if (!model.activeFence) {
            assert.equal(policy.undoSkip(makeFence(999), 10_000), null);
            break;
          }
          const base = Math.max(0, model.lastNowMs);
          const nowMs = Math.max(0, base + cmd.deltaMs);
          const undone = policy.undoSkip(model.activeFence, nowMs);
          if (nowMs < model.lastNowMs) {
            assert.equal(undone, null, 'backward clock undoSkip must return null');
          }
          model.lastSingleCommand = undone;
          // Immediate repeat undo must return null (undo is consumed once).
          if (undone !== null) {
            assert.equal(policy.undoSkip(model.activeFence, nowMs), null, 'undoSkip must not trigger twice');
          }
          break;
        }
        case 'cancelAutoplay': {
          if (model.activeFence) {
            policy.cancelAutoplay(model.activeFence);
            model.cancelledAutoplay = true;
          }
          break;
        }
        case 'advance': {
          if (!model.activeFence) {
            assert.equal(policy.advance(makeFence(999), cmd.mode), null);
            break;
          }
          const adv = policy.advance(model.activeFence, cmd.mode);
          model.lastSingleCommand = adv;
          if (adv?.kind === 'advance') {
            model.advanceCountForFence += 1;
            // Urgent passout check / still-watching must only advance in 'still-watching' mode.
            if (model.lastFrame?.postPlay?.passoutCheckDue || model.lastFrame?.attention === 'still-watching') {
              assert.equal(adv.mode, 'still-watching', 'passout check must require still-watching advance mode');
            }
          }
          break;
        }
        case 'staleFence': {
          if (!model.activeFence) break;
          const stale: QueuePlaybackFence = {
            ...model.activeFence,
            [cmd.mutateField]: cmd.mutateField === 'generation' ? model.activeFence.generation + 1 : 'stale-other',
          };
          assert.equal(policy.skip(stale), null, 'stale fence skip must be ignored');
          assert.equal(policy.dismiss(stale), false, 'stale fence dismiss must be ignored');
          assert.equal(policy.undoSkip(stale, Math.max(0, model.lastNowMs)), null, 'stale fence undo must be ignored');
          assert.equal(policy.advance(stale, 'manual'), null, 'stale fence advance must be ignored');
          if (model.lastFrame) {
            assert.equal(
              policy.update({...model.lastFrame, fence: stale, nowMs: model.lastNowMs + 100}),
              null,
              'stale fence update must be ignored',
            );
          }
          break;
        }
        case 'stop': {
          if (model.activeFence) {
            policy.stop(model.activeFence);
            model.activeFence = null;
            model.lastFrame = null;
            model.lastPromptMarkerId = undefined;
            model.advanceCountForFence = 0;
            model.autoSkippedIds.clear();
          }
          break;
        }
      }
    },
    invariant: (_policy, model, stepIndex, cmd) => {
      // 1. Single advance per fence.
      assert.ok(
        model.advanceCountForFence <= 1,
        `step ${stepIndex} (${cmd.type}): emitted ${model.advanceCountForFence} advances for one fence`,
      );

      // 2. All emitted commands carry exact active fence and valid finite bounded timestamps / entry IDs.
      const emitted: PolicyCommand[] = [
        ...model.lastResultCommands,
        ...(model.lastSingleCommand ? [model.lastSingleCommand] : []),
      ];
      for (const c of emitted) {
        assert.ok(model.activeFence !== null && sameFence(model.activeFence, c.fence), `step ${stepIndex}: command fence mismatch`);
        if (c.kind === 'seek') {
          assert.ok(Number.isFinite(c.positionSeconds), `step ${stepIndex}: non-finite seek target ${c.positionSeconds}`);
          assert.ok(c.positionSeconds >= 0, `step ${stepIndex}: negative seek target ${c.positionSeconds}`);
          if (model.duration > 0) {
            assert.ok(
              c.positionSeconds <= model.duration,
              `step ${stepIndex}: seek target ${c.positionSeconds} exceeded duration ${model.duration}`,
            );
          }
        }
        if (c.kind === 'advance') {
          assert.ok(model.lastFrame?.postPlay?.available === true, `step ${stepIndex}: advance emitted without available postPlay`);
          assert.equal(c.nextEntryId, model.lastFrame?.postPlay?.nextEntryId, `step ${stepIndex}: advance nextEntryId mismatch`);
          assert.ok(typeof c.nextEntryId === 'string' && c.nextEntryId.length > 0);
        }
      }

      // 3. View invariants on update().
      if (model.lastView && model.lastFrame) {
        const {view, commands} = model.lastView;
        const frame = model.lastFrame;
        const effectiveAttention = frame.attention ?? (frame.ended && frame.postPlay?.passoutCheckDue ? 'still-watching' : null);

        if (!frame.expanded) {
          assert.equal(view.prompt, null, `step ${stepIndex}: collapsed dock leaked prompt`);
          assert.equal(view.undo, null, `step ${stepIndex}: collapsed dock leaked undo`);
          assert.equal(view.markers.length, 0, `step ${stepIndex}: collapsed dock leaked markers`);
          assert.equal(view.endCountdown, undefined, `step ${stepIndex}: collapsed dock leaked endCountdown`);
          if (effectiveAttention) {
            assert.ok(
              commands.some(c => c.kind === 'expand' && c.reason === effectiveAttention),
              `step ${stepIndex}: urgent attention ${effectiveAttention} did not expand collapsed dock`,
            );
          }
        }

        if (effectiveAttention && effectiveAttention !== 'still-watching') {
          assert.equal(
            commands.some(c => c.kind === 'seek' || c.kind === 'advance'),
            false,
            `step ${stepIndex}: blocking attention ${effectiveAttention} emitted seek/advance`,
          );
        }

        if (view.undo !== null) {
          assert.ok(
            Number.isFinite(view.undo.remainingSeconds) &&
              view.undo.remainingSeconds > 0 &&
              view.undo.remainingSeconds <= UNDO_SECONDS,
            `step ${stepIndex}: invalid undo remainingSeconds ${view.undo.remainingSeconds}`,
          );
        }

        if (view.endCountdown !== undefined) {
          assert.ok(
            Number.isFinite(view.endCountdown.seconds) &&
              view.endCountdown.seconds >= 0 &&
              view.endCountdown.seconds <= (frame.postPlay?.countdownSeconds ?? 0),
            `step ${stepIndex}: out-of-bounds endCountdown ${view.endCountdown.seconds}`,
          );
          assert.equal(frame.ended && frame.expanded && !effectiveAttention && !model.cancelledAutoplay, true);
        }

        if (view.prompt?.kind === 'up-next' && view.prompt.countdown !== null) {
          const cd = view.prompt.countdown;
          assert.ok(Number.isFinite(cd.seconds) && cd.seconds >= 0, `step ${stepIndex}: invalid up-next countdown ${cd.seconds}`);
          if (view.prompt.sceneAfterCredits) {
            assert.equal(cd.automatic, false, `step ${stepIndex}: automatic countdown fired across post-credits scene`);
          }
        }
      }
    },
  });
});

test('segment-skip & upNext property suite: non-overlapping skip targets, clamping, monotonicity, and zero NaN/negative/OOB timestamps (160 scenarios)', () => {
  interface SegmentScenario {
    readonly duration: number;
    readonly nonOverlapping: boolean;
    readonly markers: readonly SegmentMarker[];
    readonly positions: readonly number[];
    readonly modes: Readonly<Record<string, SkipMode>>;
    readonly rate: number;
    readonly countdownSeconds: number;
    readonly elapsedA: number;
    readonly elapsedB: number;
    readonly startDuringCredits: boolean;
    readonly autoplay: boolean;
    readonly nextAvailable: boolean;
    readonly passoutDue: boolean;
    readonly kind: 'episode' | 'movie';
  }

  forAll<SegmentScenario>({
    seed: 0x5e9a1b2c,
    runs: 160,
    generate: rng => {
      const duration = rng.pick([15, 60, 300, 600, 1200, 2700, 5400]);
      const nonOverlapping = rng.bool(0.7);
      const markers = generateMarkers(rng, duration, nonOverlapping);
      const positions = [
        -10,
        -0.01,
        0,
        NaN,
        Infinity,
        -Infinity,
        duration / 2,
        duration - 15,
        duration - 0.25,
        duration,
        duration + 50,
        ...markers.flatMap(m => [m.startSeconds, (m.startSeconds + m.endSeconds) / 2, m.endSeconds - 0.5, m.endSeconds]),
      ];
      const elapsedA = rng.float(-5, 20);
      const elapsedB = elapsedA + rng.float(0, 15);
      return {
        duration,
        nonOverlapping,
        markers,
        positions,
        modes: {
          intro: rng.pick(SKIP_MODES),
          recap: rng.pick(SKIP_MODES),
          credits: rng.pick(SKIP_MODES),
          commercial: rng.pick(SKIP_MODES),
          outro: rng.pick(SKIP_MODES),
        },
        rate: rng.pick([NaN, -1, 0, 0.25, 0.5, 1, 1.5, 2, 4, Infinity]),
        countdownSeconds: rng.pick([NaN, Infinity, -5, 0, 5, 10, 15]),
        elapsedA,
        elapsedB,
        startDuringCredits: rng.bool(0.5),
        autoplay: rng.bool(0.8),
        nextAvailable: rng.bool(0.85),
        passoutDue: rng.bool(0.2),
        kind: rng.pick(['episode', 'movie']),
      };
    },
    property: s => {
      const parsed = parseSegmentMarkers(s.markers, s.duration);
      assert.equal(parsed.length, s.markers.length);

      // 1. Parsed markers stay strictly monotonic in startSeconds and within source clock.
      for (let i = 0; i < parsed.length; i++) {
        const m = parsed[i]!;
        assert.ok(Number.isFinite(m.startSeconds) && Number.isFinite(m.endSeconds));
        assert.ok(m.startSeconds >= 0 && m.endSeconds > m.startSeconds && m.endSeconds <= s.duration + 0.001);
        if (i > 0) {
          assert.ok(m.startSeconds >= parsed[i - 1]!.startSeconds, 'markers must remain sorted by startSeconds');
        }
        // skipTarget bounds: finite, non-negative, within [start, min(end, duration)].
        const target = skipTarget(m, s.duration);
        assert.ok(Number.isFinite(target), `skipTarget produced non-finite ${target}`);
        assert.ok(target >= 0, `skipTarget produced negative ${target}`);
        assert.ok(target >= Math.min(m.startSeconds, s.duration), `skipTarget ${target} landed before marker start ${m.startSeconds}`);
        assert.ok(target <= Math.min(m.endSeconds, s.duration), `skipTarget ${target} overshot min(end, duration)`);

        if (s.nonOverlapping && i + 1 < parsed.length) {
          const next = parsed[i + 1]!;
          const nextTarget = skipTarget(next, s.duration);
          assert.ok(
            target <= next.startSeconds,
            `skipTarget(${m.id})=${target} landed inside next non-overlapping segment ${next.id} [${next.startSeconds}, ${next.endSeconds}]`,
          );
          assert.ok(target <= nextTarget, 'non-overlapping skip targets must be monotonically non-decreasing');
          if (!closingKind(m.kind) && m.endSeconds - m.startSeconds > SKIP_LEAD_SECONDS) {
            assert.ok(target < m.endSeconds, 'non-closing skip should preserve SKIP_LEAD_SECONDS');
          }
        }
      }

      // 2. activeSegment & upNextOffer / upNextCountdown safety across all positions (including hostile values).
      const dismissed = new Set<string>(parsed.length > 0 ? [parsed[0]!.id] : []);
      for (const pos of s.positions) {
        const seg = activeSegment(parsed, pos, s.modes, dismissed);
        if (seg) {
          assert.equal(dismissed.has(seg.id), false, 'activeSegment returned a dismissed marker');
          assert.notEqual(s.modes[seg.kind] ?? 'ask', 'off', 'activeSegment returned an off-mode marker');
          assert.ok(pos >= seg.startSeconds && pos < seg.endSeconds - 0.5, 'activeSegment outside active window');
        }

        const offer = upNextOffer({
          markers: parsed,
          positionSeconds: pos,
          durationSeconds: s.duration,
          kind: s.kind,
          mode: s.modes.credits ?? 'ask',
          nextAvailable: s.nextAvailable,
          passoutDue: s.passoutDue,
        });
        if (!Number.isFinite(pos) || pos < 0 || !s.nextAvailable || s.passoutDue || (s.modes.credits ?? 'ask') === 'off') {
          assert.equal(offer, null, `upNextOffer should be null for pos=${pos}`);
          continue;
        }
        if (offer) {
          if (offer.marker) {
            assert.ok(offer.marker.startSeconds >= s.duration / 2, 'opening credits must never trigger upNextOffer');
            assert.ok(pos >= offer.marker.startSeconds && pos < offer.marker.endSeconds - 0.5);
          } else {
            assert.equal(s.kind, 'episode');
            assert.ok(s.duration >= 600 && pos >= s.duration - 30 && pos < s.duration - 1);
          }

          const cdA = upNextCountdown({
            offer,
            positionSeconds: pos,
            durationSeconds: s.duration,
            rate: s.rate,
            autoplay: s.autoplay,
            countdownSeconds: s.countdownSeconds,
            elapsedSeconds: s.elapsedA,
            startDuringCredits: s.startDuringCredits,
          });
          const cdB = upNextCountdown({
            offer,
            positionSeconds: pos,
            durationSeconds: s.duration,
            rate: s.rate,
            autoplay: s.autoplay,
            countdownSeconds: s.countdownSeconds,
            elapsedSeconds: s.elapsedB,
            startDuringCredits: s.startDuringCredits,
          });

          for (const cd of [cdA, cdB]) {
            if (cd !== null) {
              assert.ok(Number.isFinite(cd.seconds) && cd.seconds >= 0, `invalid countdown seconds ${cd.seconds}`);
              assert.equal(s.autoplay, true, 'countdown must be null when autoplay is false');
              if (offer.marker && followedByScene(offer.marker, s.duration)) {
                assert.equal(cd.automatic, false, 'scene after credits must never produce automatic countdown');
              }
            }
          }
          // Monotonicity in elapsed time when automatic during credits.
          if (cdA && cdB && cdA.automatic && cdB.automatic) {
            assert.ok(cdB.seconds <= cdA.seconds, `automatic countdown grew as elapsed increased: ${cdA.seconds} -> ${cdB.seconds}`);
          }
        }
      }
    },
  });
});

test('PlayerQueue stateful model enforces monotonic revisions, valid next/previous/select transitions, and hidden/removed exclusion (80 sequences)', () => {
  type QEntrySpec = Readonly<{id: string; itemId: string; hidden: boolean; removed: boolean}>;
  type QCmd =
    | Readonly<{
        type: 'adopt';
        revisionDelta: number;
        seqDelta: number;
        repeat: 'off' | 'one' | 'all';
        shuffled: boolean;
        entries: readonly QEntrySpec[];
        currentIndex: number;
        nextIndex: number;
      }>
    | Readonly<{type: 'select'; entryId: string}>
    | Readonly<{type: 'reset'}>;

  interface QModel {
    maxRev: bigint;
    maxSeq: bigint;
    queueId: string;
    adoptedCount: number;
  }

  runModel<QCmd, PlayerQueue, QModel>({
    seed: 0x090e0e01,
    runs: 80,
    generate: rng => {
      const cmds: QCmd[] = [];
      const steps = rng.int(8, 16);
      for (let i = 0; i < steps; i++) {
        if (i > 0 && rng.bool(0.1)) {
          cmds.push({type: 'reset'});
          continue;
        }
        if (i > 0 && rng.bool(0.25)) {
          cmds.push({type: 'select', entryId: `e-${rng.int(0, 6)}`});
          continue;
        }
        const count = rng.int(1, 6);
        const currentIndex = rng.int(-1, count - 1);
        const entries: QEntrySpec[] = [];
        for (let j = 0; j < count; j++) {
          const hidden = rng.bool(0.25);
          // Only currentEntryId may have removed=true per QueueSnapshot invariants.
          const removed = j === currentIndex && rng.bool(0.25);
          entries.push({id: `e-${j}`, itemId: `item-${j}`, hidden, removed});
        }
        cmds.push({
          type: 'adopt',
          revisionDelta: rng.pick([-2, -1, 0, 1, 2, 5]),
          seqDelta: rng.pick([-1, 0, 1, 3]),
          repeat: rng.pick(['off', 'one', 'all']),
          shuffled: rng.bool(0.3),
          entries,
          currentIndex,
          nextIndex: rng.int(-1, count - 1),
        });
      }
      return cmds;
    },
    setup: () => ({
      sut: new PlayerQueue(BASE_SCOPE),
      model: {maxRev: 0n, maxSeq: 0n, queueId: 'q-1', adoptedCount: 0},
    }),
    step: (cmd, queue, model) => {
      if (cmd.type === 'reset') {
        queue.reset(BASE_SCOPE);
        model.maxRev = 0n;
        model.maxSeq = 0n;
        model.adoptedCount = 0;
        return;
      }
      if (cmd.type === 'select') {
        const action = queue.select(cmd.entryId);
        const snap = queue.getSnapshot();
        const entry = snap?.queue.entries.find(e => e.id === cmd.entryId);
        const selectable = !!entry && !entry.hidden && !entry.removed;
        assert.equal(action !== null, selectable, `select(${cmd.entryId}) disagreed with entry visibility`);
        if (action && snap) {
          assert.equal(action.queueId, snap.queue.id);
          assert.equal(action.expectedRevision, snap.queue.revision);
        }
        return;
      }

      const rev = model.maxRev === 0n ? 1n : BigInt(Math.max(1, Number(model.maxRev) + cmd.revisionDelta));
      const seq = model.maxSeq === 0n ? 1n : BigInt(Math.max(0, Number(model.maxSeq) + cmd.seqDelta));
      const currentEntry = cmd.currentIndex >= 0 ? cmd.entries[cmd.currentIndex] : undefined;
      const nextEntry = cmd.nextIndex >= 0 ? cmd.entries[cmd.nextIndex] : undefined;
      const nextAvailable = !!nextEntry;
      const next = nextAvailable
        ? {entryId: nextEntry.id, available: true, reason: 'ready' as const}
        : {entryId: null, available: false, reason: 'end' as const};

      const raw = {
        queue: {
          id: model.queueId,
          scope: BASE_SCOPE,
          revision: rev.toString(),
          highestSeenSequence: seq.toString(),
          replayWindow: {results: 256, bodies: 32},
          repeat: cmd.repeat,
          shuffled: cmd.shuffled,
          currentEntryId: currentEntry ? currentEntry.id : null,
          currentPlaybackId: currentEntry ? `pb-${currentEntry.id}` : null,
          entries: cmd.entries.map(e =>
            e.hidden
              ? {id: e.id, hidden: true, removed: e.removed}
              : {
                  id: e.id,
                  hidden: false,
                  removed: e.removed,
                  itemId: e.itemId,
                  editionId: null,
                  partId: null,
                  sourceContext: {kind: 'playlist', id: 'pl-1', revision: '1', entryId: e.id},
                },
          ),
        },
        items: cmd.entries
          .filter(e => !e.hidden)
          .map(e => ({entryId: e.id, itemId: e.itemId, title: `Title ${e.itemId}`, kind: 'episode'})),
        next,
        postPlay: {
          nextEntryId: next.entryId,
          available: next.available,
          reason: next.reason,
          countdownMs: 10000,
          autoplay: true,
          passoutCheckDue: false,
          automaticAdvances: 0,
          startDuringCredits: false,
        },
      };

      const shouldAccept = model.adoptedCount === 0 || (rev >= model.maxRev && seq >= model.maxSeq);
      const accepted = queue.adopt(raw);
      assert.equal(accepted, shouldAccept, `adopt(rev=${rev}, seq=${seq}) vs max=(${model.maxRev}, ${model.maxSeq})`);
      if (accepted) {
        model.maxRev = rev;
        model.maxSeq = seq;
        model.adoptedCount += 1;
      }
    },
    invariant: (queue, model) => {
      const snap = queue.getSnapshot();
      if (model.adoptedCount === 0) {
        assert.equal(snap, null);
        assert.equal(queue.next(), null);
        assert.equal(queue.previous(), null);
        assert.deepEqual(queue.upcoming(), []);
        return;
      }
      assert.ok(snap !== null);
      assert.equal(BigInt(snap.queue.revision), model.maxRev);
      assert.equal(BigInt(snap.queue.highestSeenSequence), model.maxSeq);

      // next() matches snap.next.available and carries exact queue revision.
      const nextAction = queue.next();
      assert.equal(nextAction !== null, snap.next.available);
      if (nextAction) {
        assert.equal(nextAction.queueId, snap.queue.id);
        assert.equal(nextAction.expectedRevision, snap.queue.revision);
      }

      // upcoming() excludes hidden, removed, current, and prior entries, preserving queue order.
      const upcoming = queue.upcoming();
      const currentIdx = snap.queue.entries.findIndex(e => e.id === snap.queue.currentEntryId);
      const expectedUpcomingIds = snap.queue.entries
        .slice(currentIdx + 1)
        .filter(e => !e.hidden && !e.removed)
        .map(e => e.id);
      assert.deepEqual(
        upcoming.map(item => item.entryId),
        expectedUpcomingIds,
      );
    },
  });
});

test('AutomaticQuality stateful model enforces bounded escalation, hold window, one-step-up monotonicity, and finite estimates (80 sequences)', () => {
  type QualCmd =
    | Readonly<{type: 'sample'; deltaMs: number; kbps: number}>
    | Readonly<{type: 'stalled'; deltaMs: number}>
    | Readonly<{type: 'decide'; deltaMs: number}>;

  interface QualModel {
    nowMs: number;
    holdMs: number;
    stallWindowMs: number;
    steps: ReturnType<typeof offeredQualities>;
    originalKbps: number;
    currentIndex: number;
    lastChangeMs: number;
    lastStallMs: number;
  }

  runModel<QualCmd, AutomaticQuality, QualModel>({
    seed: 0x0a0700a1,
    runs: 80,
    generate: rng => {
      const count = rng.int(15, 30);
      const cmds: QualCmd[] = [];
      for (let i = 0; i < count; i++) {
        const deltaMs = rng.pick([0, 500, 2_000, 5_000, 10_000, 20_000, 35_000, 120_000]);
        const kind = rng.weighted([
          {weight: 45, value: 'sample' as const},
          {weight: 20, value: 'stalled' as const},
          {weight: 35, value: 'decide' as const},
        ]);
        if (kind === 'sample') {
          const kbps = rng.pick([NaN, -100, 0, 500, 1_500, 4_000, 8_000, 20_000, 60_000, Infinity]);
          cmds.push({type: 'sample', deltaMs, kbps});
        } else {
          cmds.push({type: kind, deltaMs});
        }
      }
      return cmds;
    },
    setup: runSeed => {
      const originalKbps = [6_000, 12_000, 25_000, 40_000][runSeed % 4]!;
      const height = [720, 1080, 2160][runSeed % 3]!;
      const steps = offeredQualities({height, bitrateKbps: originalKbps});
      const holdMs = 15_000;
      const stallWindowMs = 30_000;
      const model: QualModel = {
        nowMs: 1_000,
        holdMs,
        stallWindowMs,
        steps,
        originalKbps,
        currentIndex: -1,
        lastChangeMs: -Infinity,
        lastStallMs: -Infinity,
      };
      const sut = new AutomaticQuality({
        steps,
        originalKbps,
        now: () => model.nowMs,
        holdMs,
        stallWindowMs,
      });
      return {sut, model};
    },
    step: (cmd, aq, model) => {
      model.nowMs += cmd.deltaMs;
      if (cmd.type === 'sample') {
        aq.sample(cmd.kbps);
      } else if (cmd.type === 'stalled') {
        aq.stalled();
        model.lastStallMs = model.nowMs;
      } else {
        const decision = aq.decide();
        if (decision !== undefined) {
          assert.ok(
            model.nowMs - model.lastChangeMs >= model.holdMs,
            `quality changed after only ${model.nowMs - model.lastChangeMs}ms (< holdMs=${model.holdMs})`,
          );
          const nextIndex = decision === null ? -1 : model.steps.findIndex(s => s.id === decision.id);
          assert.ok(nextIndex >= -1 && nextIndex < model.steps.length, `decision outside offered ladder: ${decision?.id}`);
          assert.notEqual(nextIndex, model.currentIndex, 'decide() returned current step as a change');
          if (nextIndex < model.currentIndex) {
            // Escalation (stepping up): strictly 1 step at a time, never within stallWindowMs of a stall.
            assert.equal(model.currentIndex - nextIndex, 1, `stepped up by ${model.currentIndex - nextIndex} steps at once`);
            assert.ok(
              model.nowMs - model.lastStallMs > model.stallWindowMs,
              `stepped up only ${model.nowMs - model.lastStallMs}ms after stall`,
            );
          }
          model.currentIndex = nextIndex;
          model.lastChangeMs = model.nowMs;
        }
      }
    },
    invariant: (aq, model) => {
      if (aq.estimate !== undefined) {
        assert.ok(Number.isFinite(aq.estimate) && aq.estimate > 0, `invalid throughput estimate ${aq.estimate}`);
      }
      const step = aq.step;
      if (model.currentIndex < 0) {
        assert.equal(step, undefined);
      } else {
        assert.deepEqual(step, model.steps[model.currentIndex]);
        assert.ok(step!.videoKbps + (step!.audioKbps ?? 0) < model.originalKbps);
      }
    },
  });
});
