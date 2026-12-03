/**
 * Audiobook playback helpers shared across clients:
 * - Fine-grained 0.1x speed steps (0.5x..3.0x) while keeping legacy 0.25x presets valid.
 * - Progressive smart rewind on resume based on pause duration.
 * - Gentle sleep-timer volume fade-out curve.
 */

export const AUDIOBOOK_SPEED_STEPS: readonly number[] = Object.freeze(
  Array.from({length: 26}, (_, index) => Number((0.5 + index * 0.1).toFixed(1))),
);

const LEGACY_AUDIOBOOK_SPEEDS: readonly number[] = [0.75, 1.25, 1.75];

export function isValidAudiobookSpeed(rate: number): boolean {
  if (!Number.isFinite(rate) || rate < 0.5 - 1e-6 || rate > 3.0 + 1e-6) return false;
  if (Math.abs(rate * 10 - Math.round(rate * 10)) < 1e-6) return true;
  return LEGACY_AUDIOBOOK_SPEEDS.some(preset => Math.abs(rate - preset) < 1e-6);
}

/**
 * Progressive smart rewind on audiobook resume:
 * - < 10 s pause: 0 s
 * - 10 s .. < 1 min: 3 s
 * - 1 min .. < 5 min: 5 s
 * - 5 min .. < 30 min: 15 s
 * - >= 30 min: 30 s
 * Capped by `maxRewindSeconds` when configured.
 */
export function progressiveSmartRewindSeconds(pauseMs: number, maxRewindSeconds = 30): number {
  if (!Number.isFinite(pauseMs) || pauseMs < 10_000) return 0;
  if (!Number.isFinite(maxRewindSeconds) || maxRewindSeconds <= 0) return 0;
  let rewind = 30;
  if (pauseMs < 60_000) rewind = 3;
  else if (pauseMs < 300_000) rewind = 5;
  else if (pauseMs < 1_800_000) rewind = 15;
  return Math.min(rewind, maxRewindSeconds);
}

export const SLEEP_TIMER_FADE_MS = 10_000;
export const SLEEP_TIMER_FADE_STEP_MS = 1_000;

/** Linear fade-out volume for the final `fadeMs` of a sleep timer. */
export function sleepTimerFadeVolume(baseVolume: number, remainingMs: number, fadeMs = SLEEP_TIMER_FADE_MS): number {
  if (!Number.isFinite(baseVolume) || baseVolume <= 0) return 0;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0;
  if (!Number.isFinite(fadeMs) || fadeMs <= 0) return Math.min(1, baseVolume);
  const ratio = Math.min(1, Math.max(0, remainingMs / fadeMs));
  return Math.min(1, Math.max(0, Number((baseVolume * ratio).toFixed(4))));
}
