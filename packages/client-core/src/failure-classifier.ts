/**
 * Unified playback engine failure classifier shared across web, native (iOS/Android), and Vega.
 *
 * Maps normalized engine facts to canonical `PlayerFailureCode` values for server-side escalation
 * while preventing transient network faults, HTTP delivery errors, and HTTP 410 `stream_replaced`
 * responses from poisoning codec failure memory.
 */
import type {PlayerFailureCode} from './client-profile.ts';

export const CANONICAL_FAILURE_CODES: ReadonlySet<PlayerFailureCode> = new Set<PlayerFailureCode>([
  'decode_error',
  'audio_decode_error',
  'source_not_supported',
  'manifest_incompatible',
  'stalled_without_data',
  'engine_error',
]);

/** Failure codes that represent definite codec/container/manifest incompatibility (not transient stalls). */
export const CERTAIN_CODEC_FAILURE_CODES: ReadonlySet<PlayerFailureCode> = new Set<PlayerFailureCode>([
  'decode_error',
  'audio_decode_error',
  'source_not_supported',
  'manifest_incompatible',
]);

export function isPlayerFailureCode(value: unknown): value is PlayerFailureCode {
  return typeof value === 'string' && CANONICAL_FAILURE_CODES.has(value as PlayerFailureCode);
}

export type EngineFailureFacts = Readonly<{
  httpStatus?: unknown;
  /** Optional server error code (e.g. `'stream_replaced'`, `'session_ended'`) accompanying an HTTP error. */
  httpCode?: unknown;
  networkError?: unknown;
  deliveryError?: unknown;
  engineCode?: unknown;
  audioOnlyFailure?: unknown;
  manifestError?: unknown;
  hasPlayed?: unknown;
  uncertain?: unknown;
  detail?: unknown;
  /**
   * Whether generic `'engine_error'` is allowed to escalate directly. Defaults to `true`.
   * Platforms whose native classifier treats generic `'engine_error'` as non-escalatable pass `false`.
   */
  allowGenericEngineCode?: boolean;
  /**
   * Fallback code emitted when `hasPlayed === false && uncertain !== true` and no explicit engine
   * code was supplied. Defaults to `'source_not_supported'`.
   */
  startupFallbackCode?: PlayerFailureCode | null;
}>;

export type EngineFailureClassification = Readonly<{
  /** True when the failure is a retryable transport / transient HTTP error (408, 429, 5xx). */
  network: boolean;
  /** True when a media/session endpoint answered HTTP 410 `stream_replaced` (superseded generation). */
  streamReplaced: boolean;
  /** Canonical player failure code when the server should re-plan/escalate, else `null`. */
  engine: PlayerFailureCode | null;
}>;

/**
 * Classifies normalized media-engine failure facts into one canonical result:
 * - HTTP 410 `stream_replaced` -> refresh active session (`streamReplaced: true`, never `decode_error`).
 * - HTTP 4xx/5xx -> transport/delivery policy (`network: true` for 408/429/5xx, never teaches decoder failure).
 * - `deliveryError` / `networkError` -> transport/delivery policy, never teaches decoder failure.
 * - `audioOnlyFailure` -> `'audio_decode_error'`.
 * - `manifestError` -> `'manifest_incompatible'`.
 * - Explicit canonical `engineCode` -> preserved (respecting `allowGenericEngineCode`).
 * - Pre-first-frame non-uncertain failure (`hasPlayed === false && uncertain !== true`) -> `startupFallbackCode`.
 */
export function classifyEngineFailure(facts: EngineFailureFacts): EngineFailureClassification {
  const status = typeof facts.httpStatus === 'number' && Number.isInteger(facts.httpStatus) ? facts.httpStatus : undefined;
  const httpCode = typeof facts.httpCode === 'string' ? facts.httpCode : '';
  const detail = typeof facts.detail === 'string' ? facts.detail : '';

  const isReplaced = httpCode === 'stream_replaced'
    || facts.engineCode === 'stream_replaced'
    || (status === 410 && /stream_replaced/i.test(detail));

  if (isReplaced) {
    return Object.freeze({network: false, streamReplaced: true, engine: null});
  }

  if (status !== undefined && status >= 400 && status <= 599) {
    return Object.freeze({
      network: status >= 500 || status === 408 || status === 429,
      streamReplaced: false,
      engine: null,
    });
  }

  if (facts.deliveryError === true) {
    return Object.freeze({network: facts.networkError === true, streamReplaced: false, engine: null});
  }

  if (facts.networkError === true) {
    return Object.freeze({network: true, streamReplaced: false, engine: null});
  }

  if (facts.audioOnlyFailure === true) {
    return Object.freeze({network: false, streamReplaced: false, engine: 'audio_decode_error'});
  }

  if (facts.manifestError === true) {
    return Object.freeze({network: false, streamReplaced: false, engine: 'manifest_incompatible'});
  }

  const allowGeneric = facts.allowGenericEngineCode !== false;
  if (isPlayerFailureCode(facts.engineCode)) {
    if (facts.engineCode !== 'engine_error' || allowGeneric) {
      return Object.freeze({network: false, streamReplaced: false, engine: facts.engineCode});
    }
    // Pre-first-frame non-uncertain engine_error (e.g. Android Media3 unmapped direct-play audio track)
    // still escalates as uncertain `'engine_error'` so the server can re-plan without 7-day poisoning.
    if (facts.hasPlayed === false && facts.uncertain !== true) {
      return Object.freeze({network: false, streamReplaced: false, engine: 'engine_error'});
    }
    return Object.freeze({network: false, streamReplaced: false, engine: null});
  }

  if (facts.hasPlayed === false && facts.uncertain !== true) {
    const fallback = facts.startupFallbackCode === undefined ? 'source_not_supported' : facts.startupFallbackCode;
    return Object.freeze({network: false, streamReplaced: false, engine: fallback});
  }

  return Object.freeze({network: false, streamReplaced: false, engine: null});
}

export type PrematureEndedFacts = Readonly<{
  positionMs: number;
  durationMs: number;
  hasPlayed: boolean;
  playedMs?: number;
  pendingSeekMs?: number;
}>;

/**
 * Defensive premature-`ended` guard, the same rule the Roku player applies:
 * True when an engine fires `ended` at <= 1s on an item with known duration > 15s where
 * zero meaningful playback occurred and no seek targeted near the end.
 */
export function isPrematureEnded(facts: PrematureEndedFacts): boolean {
  if (!Number.isFinite(facts.positionMs) || !Number.isFinite(facts.durationMs)) return false;
  if (facts.durationMs <= 15_000) return false;
  if (facts.positionMs > 1000) return false;
  if (facts.hasPlayed) return false;
  if (facts.playedMs !== undefined && Number.isFinite(facts.playedMs) && facts.playedMs >= 1000) return false;
  if (facts.pendingSeekMs !== undefined && Number.isFinite(facts.pendingSeekMs) && facts.pendingSeekMs > 1000) return false;
  return true;
}
