import {CERTAIN_CODEC_FAILURE_CODES, classifyEngineFailure} from '../../../../../packages/client-core/src/failure-classifier';
import type {PlayerFailureCode} from '../../../../../packages/client-core/src/client-profile';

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

/** Native error wrapping differs, but HTTP delivery and startup recovery share one policy. */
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
    uncertain: fact.uncertain !== true ? false : true,
    detail: fact.errorDetail ?? fact.detail,
    allowGenericEngineCode: false,
    startupFallbackCode: 'source_not_supported',
  });
  return {network: result.network, engine: result.engine};
}

/** True when a media failure fact represents HTTP 410 `stream_replaced` (superseded generation). */
export function isStreamReplacedFailure(fact: FailureFact): boolean {
  return classifyEngineFailure({
    httpStatus: fact.httpStatus,
    httpCode: fact.httpCode,
    engineCode: fact.engineCode,
    detail: fact.errorDetail ?? fact.detail,
  }).streamReplaced;
}

/** E-mobile-27: a media failure at the natural end (within a second of a known duration) is the
 * end of the item, not a stop. A short clip's last read can fail on the server after the final
 * frame; the viewer saw it all, so it is Finished with Replay, never "Playback stopped". */
export function atNaturalEnd(position: unknown, duration: unknown): boolean {
  return typeof position === 'number' && typeof duration === 'number' && Number.isFinite(position) && Number.isFinite(duration)
    && duration > 0 && position >= duration - 1;
}

/** N1-7 (states 10 and 11): what the viewer is told about a failure, classified once from the facts
 * the player has. `undefined` keeps the neutral sentence: the cause is genuinely unknown. */
export type NativePlaybackFailureReason = 'connection' | 'stream-ended' | 'unsupported';
export function playbackFailureReason(fact: FailureFact): NativePlaybackFailureReason | undefined {
  const failure = classifyPlaybackFailure(fact);
  if (failure.engine && CERTAIN_CODEC_FAILURE_CODES.has(failure.engine)) return 'unsupported';
  if (failure.network) return 'connection';
  // The server answered but would not go on (a 4xx, an ended lease, a stream it no longer has).
  const status = fact.httpStatus;
  if (fact.deliveryError === true || typeof status === 'number' && status >= 400 && status <= 499) return 'stream-ended';
  return undefined;
}
