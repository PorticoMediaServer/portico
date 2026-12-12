import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIOBOOK_SPEED_STEPS,
  PlaybackPolicy,
  SLEEP_TIMER_FADE_MS,
  isValidAudiobookSpeed,
  progressiveSmartRewindSeconds,
  sleepTimerFadeVolume,
} from '../src/index.ts';
import {fence, frame, intro, credits} from './fixtures.ts';

test('audiobook speed steps cover 0.5x to 3.0x in 0.1x increments and keep legacy 0.25x presets valid', () => {
  assert.equal(AUDIOBOOK_SPEED_STEPS.length, 26);
  assert.equal(AUDIOBOOK_SPEED_STEPS[0], 0.5);
  assert.equal(AUDIOBOOK_SPEED_STEPS[AUDIOBOOK_SPEED_STEPS.length - 1], 3.0);
  for (const rate of [0.5, 0.75, 1.0, 1.1, 1.25, 1.3, 1.75, 2.4, 3.0]) {
    assert.equal(isValidAudiobookSpeed(rate), true, `expected ${rate} to be valid`);
  }
  for (const rate of [0, 0.4, 0.49, 1.03, 3.05, 4, NaN, Infinity]) {
    assert.equal(isValidAudiobookSpeed(rate), false, `expected ${rate} to be rejected`);
  }
});

test('progressive smart rewind scales smoothly with pause duration and respects max cap', () => {
  assert.equal(progressiveSmartRewindSeconds(0), 0);
  assert.equal(progressiveSmartRewindSeconds(9_999), 0);
  assert.equal(progressiveSmartRewindSeconds(10_000), 3);
  assert.equal(progressiveSmartRewindSeconds(59_999), 3);
  assert.equal(progressiveSmartRewindSeconds(60_000), 5);
  assert.equal(progressiveSmartRewindSeconds(299_999), 5);
  assert.equal(progressiveSmartRewindSeconds(300_000), 15);
  assert.equal(progressiveSmartRewindSeconds(1_799_999), 15);
  assert.equal(progressiveSmartRewindSeconds(1_800_000), 30);
  assert.equal(progressiveSmartRewindSeconds(3_600_000, 15), 15);
  assert.equal(progressiveSmartRewindSeconds(3_600_000, 0), 0);
  assert.equal(progressiveSmartRewindSeconds(NaN), 0);
});

test('sleep timer fade volume ramps linearly to zero over the fade window', () => {
  assert.equal(sleepTimerFadeVolume(0.8, SLEEP_TIMER_FADE_MS), 0.8);
  assert.equal(sleepTimerFadeVolume(0.8, SLEEP_TIMER_FADE_MS / 2), 0.4);
  assert.equal(sleepTimerFadeVolume(0.8, 0), 0);
  assert.equal(sleepTimerFadeVolume(0, 5000), 0);
});

test('PlaybackPolicy clamps slight VFR/HLS EOF position overshoot and negative jitter instead of throwing', () => {
  const policy = new PlaybackPolicy();
  policy.begin(fence, [intro, credits], 1400);
  const overshoot = policy.update(frame({positionSeconds: 1400.75, durationSeconds: 1400}));
  assert.ok(overshoot);
  const negative = policy.update(frame({positionSeconds: -0.25, durationSeconds: 1400}));
  assert.ok(negative);
  assert.throws(() => policy.update(frame({positionSeconds: Number.NaN, durationSeconds: 1400})), /invalid_player_state/);
});
