import {atNaturalEnd, isStreamReplacedFailure, type NativePlaybackFailureReason} from '../../../../../../native/src-next/platform/playback/playback-failure';
import {CERTAIN_CODEC_FAILURE_CODES, classifyEngineFailure} from '../../../../../../../packages/client-core/src/failure-classifier';
import type {PlayerFailureCode} from '../../../../../../../packages/client-core/src/client-profile';

export {atNaturalEnd, isStreamReplacedFailure, type NativePlaybackFailureReason};

type FailureFact = {
  httpStatus?: unknown;
  httpCode?: unknown;
  networkError?: unknown;
  deliveryError?: unknown;
  engineCode?: unknown;
  audioOnlyFailure?: unknown;
  manifestError?: unknown;
  hasPlayed?: unknown;
  uncertain?: unknown;
  errorDetail?: unknown;
  detail?: unknown;
};

/**
 * Vega override of `classifyPlaybackFailure`: preserves short-lived transient engine failure codes
 * (`stalled_without_data`, `engine_error`) so `server-next` escalates playback immediately without
 * recording a 7-day codec ban for inferred startup stalls, unset GStreamer errors, mid-play freezes,
 * or working-set budget limits.
 */
export function classifyPlaybackFailure(fact: FailureFact): {network: boolean; engine: PlayerFailureCode | null} {
  const result = classifyEngineFailure({
    httpStatus: fact.httpStatus,
    httpCode: fact.httpCode,
    networkError: fact.networkError,
    deliveryError: fact.deliveryError,
    engineCode: fact.engineCode,
    audioOnlyFailure: fact.audioOnlyFailure,
    manifestError: fact.manifestError,
    hasPlayed: fact.hasPlayed,
    uncertain: fact.uncertain,
    detail: fact.errorDetail ?? fact.detail,
    allowGenericEngineCode: true,
    startupFallbackCode: 'engine_error',
  });
  return {network: result.network, engine: result.engine};
}

export function playbackFailureReason(fact: FailureFact): NativePlaybackFailureReason | undefined {
  const failure = classifyPlaybackFailure(fact);
  if (failure.engine && CERTAIN_CODEC_FAILURE_CODES.has(failure.engine)) return 'unsupported';
  if (failure.network) return 'connection';
  const status = fact.httpStatus;
  if (fact.deliveryError === true || typeof status === 'number' && status >= 400 && status <= 499) return 'stream-ended';
  return undefined;
}
