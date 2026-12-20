import {atNaturalEnd, type NativePlaybackFailureReason} from '../../../../../../native/src-next/platform/playback/playback-failure';
import type {PlayerFailureCode} from '../../../../../../../packages/client-core/src/client-profile';

export {atNaturalEnd, type NativePlaybackFailureReason};

type FailureFact = {
  httpStatus?: unknown;
  networkError?: unknown;
  deliveryError?: unknown;
  engineCode?: unknown;
  hasPlayed?: unknown;
  uncertain?: unknown;
};

const ENGINE_FAILURE_CODES: ReadonlySet<string> = new Set<PlayerFailureCode>([
  'decode_error',
  'source_not_supported',
  'audio_decode_error',
  'manifest_incompatible',
  'stalled_without_data',
  'engine_error',
]);

const CERTAIN_CODEC_FAILURE_CODES: ReadonlySet<string> = new Set<PlayerFailureCode>([
  'decode_error',
  'source_not_supported',
  'audio_decode_error',
  'manifest_incompatible',
]);

/**
 * Vega override of `classifyPlaybackFailure`: preserves short-lived transient engine failure codes
 * (`stalled_without_data`, `engine_error`) so `server-next` escalates playback immediately without
 * recording a 7-day codec ban for inferred startup stalls, unset GStreamer errors, mid-play freezes,
 * or working-set budget limits.
 */
export function classifyPlaybackFailure(fact: FailureFact): {network: boolean; engine: PlayerFailureCode | null} {
  const status = fact.httpStatus;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    return {network: status >= 500 || status === 408 || status === 429, engine: null};
  }
  if (fact.deliveryError === true) return {network: fact.networkError === true, engine: null};
  if (fact.networkError === true) return {network: true, engine: null};
  const explicit = typeof fact.engineCode === 'string' && ENGINE_FAILURE_CODES.has(fact.engineCode)
    ? fact.engineCode as PlayerFailureCode
    : null;
  const engine = explicit ?? (fact.hasPlayed === false && fact.uncertain !== true ? 'engine_error' : null);
  return {network: false, engine};
}

export function playbackFailureReason(fact: FailureFact): NativePlaybackFailureReason | undefined {
  const failure = classifyPlaybackFailure(fact);
  if (failure.engine && CERTAIN_CODEC_FAILURE_CODES.has(failure.engine)) return 'unsupported';
  if (failure.network) return 'connection';
  const status = fact.httpStatus;
  if (fact.deliveryError === true || typeof status === 'number' && status >= 400 && status <= 499) return 'stream-ended';
  return undefined;
}
