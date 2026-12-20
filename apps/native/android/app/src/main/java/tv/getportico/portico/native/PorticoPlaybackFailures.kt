package tv.getportico.portico.native

import android.media.MediaCodec
import androidx.media3.common.PlaybackException

internal enum class Media3RecoveryAction {
  NONE,
  PASSTHROUGH_PCM_FALLBACK,
  RECLAIM_REPREPARE,
  BEHIND_LIVE_WINDOW_RECOVER,
}

/** The actual emitted classification and bounded recovery policy, independent of an Android player or clock. */
internal object PorticoPlaybackFailures {
  const val MAX_BEHIND_LIVE_RETRIES = 2
  const val MIN_BEHIND_LIVE_RETRY_SPACING_MS = 10_000L
  const val TRANSIENT_DECODER_TIMEOUT_MARKER = "transient_decoder_timeout"

  val AUDIO_OUTPUT_ERRORS = setOf(
      PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
      PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED,
      PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_WRITE_FAILED,
      PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_INIT_FAILED,
  )

  private val TRANSIENT_TIMEOUT_ELIGIBLE_CODES = setOf(
      PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
      PlaybackException.ERROR_CODE_DECODING_FAILED,
      PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
  )

  /**
   * Detects transient hardware decoder startup timeouts and resource-starvation faults (such as
   * `MediaCodec.CodecException` with `isTransient`/`isRecoverable` or `MediaCodec.start()` timing
   * out under memory pressure) so they trigger immediate session fallback without permanently
   * striking the codec in server failure memory.
   */
  fun isTransientDecoderTimeout(error: PlaybackException): Boolean {
    if (error.errorCode !in TRANSIENT_TIMEOUT_ELIGIBLE_CODES) return false
    var isTransient = false
    var isRecoverable = false
    val details = ArrayList<String>(4)
    for (cause in generateSequence<Throwable>(error) { it.cause }.take(8)) {
      cause.message?.takeIf { it.isNotBlank() }?.let { details.add(it) }
      if (cause is MediaCodec.CodecException) {
        if (cause.isTransient) isTransient = true
        if (cause.isRecoverable) isRecoverable = true
        cause.diagnosticInfo?.takeIf { it.isNotBlank() }?.let { details.add(it) }
      }
    }
    return isTransientDecoderTimeout(
        errorCode = error.errorCode,
        isTransientCodecException = isTransient,
        isRecoverableCodecException = isRecoverable,
        causeDetails = details,
    )
  }

  /** Pure classification helper for transient MediaCodec timeouts, independent of Android runtime. */
  fun isTransientDecoderTimeout(
    errorCode: Int,
    isTransientCodecException: Boolean = false,
    isRecoverableCodecException: Boolean = false,
    causeDetails: List<String> = emptyList(),
  ): Boolean {
    if (errorCode !in TRANSIENT_TIMEOUT_ELIGIBLE_CODES) return false
    if (isTransientCodecException || isRecoverableCodecException) return true
    for (raw in causeDetails) {
      val lower = raw.lowercase()
      if (lower.contains("previous call to start exceeded timeout") ||
          lower.contains("exceeded timeout") ||
          lower.contains("resource_busy") ||
          lower.contains("insufficient_resource") ||
          lower.contains("error_insufficient_resource")) {
        return true
      }
      val hasTimeout = lower.contains("timed out") || lower.contains("timeout")
      if (hasTimeout && (lower.contains("start") || lower.contains("starting") || lower.contains("codec") || lower.contains("decoder"))) {
        return true
      }
    }
    return false
  }

  /** Choose a bounded in-engine recovery action before escalating a failure to JS/server. */
  fun chooseRecovery(
    errorCode: Int,
    httpStatus: Int,
    passthroughDisabled: Boolean,
    passthroughFallbackTried: Boolean,
    listeningActive: Boolean,
    reclaimRetryTried: Boolean,
    isLive: Boolean,
    behindLiveRetryCount: Int,
    msSinceLastBehindLiveRetry: Long,
  ): Media3RecoveryAction {
    if (httpStatus >= 400) return Media3RecoveryAction.NONE
    if (errorCode in AUDIO_OUTPUT_ERRORS && !passthroughFallbackTried && !passthroughDisabled && !listeningActive) {
      return Media3RecoveryAction.PASSTHROUGH_PCM_FALLBACK
    }
    if (errorCode == PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED && !reclaimRetryTried) {
      return Media3RecoveryAction.RECLAIM_REPREPARE
    }
    if (errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW &&
        isLive &&
        behindLiveRetryCount < MAX_BEHIND_LIVE_RETRIES &&
        (behindLiveRetryCount == 0 || msSinceLastBehindLiveRetry >= MIN_BEHIND_LIVE_RETRY_SPACING_MS)) {
      return Media3RecoveryAction.BEHIND_LIVE_WINDOW_RECOVER
    }
    return Media3RecoveryAction.NONE
  }

  fun classify(
    errorCode: Int,
    httpStatus: Int,
    localSource: Boolean = false,
    passthroughExhausted: Boolean = false,
    reclaimExhausted: Boolean = false,
    transientDecoderTimeout: Boolean = false,
  ): HashMap<String, Any?> {
    val localIoError = localSource && httpStatus < 400 && errorCode in NETWORK_ERRORS
    val delivery = httpStatus >= 400 || errorCode in DELIVERY_ERRORS || localIoError
    val network = if (httpStatus >= 400) httpStatus in 500..599 || httpStatus == 408 || httpStatus == 429
        else !localSource && errorCode in NETWORK_ERRORS
    val engine = when {
      transientDecoderTimeout && errorCode in TRANSIENT_TIMEOUT_ELIGIBLE_CODES -> "engine_error"
      errorCode in DECODE_ERRORS -> "decode_error"
      passthroughExhausted && errorCode in AUDIO_OUTPUT_ERRORS -> "decode_error"
      errorCode in SOURCE_ERRORS -> "source_not_supported"
      else -> ""
    }
    val fact = HashMap<String, Any?>()
    fact["networkError"] = network
    fact["deliveryError"] = delivery
    fact["httpStatus"] = httpStatus
    // A time-out, or a failure in another process, is not evidence about the media.
    fact["uncertain"] = !network && !delivery && engine.isEmpty() && errorCode in UNCERTAIN_ERRORS
    fact["engineCode"] = if (network || delivery) "" else engine
    return fact
  }

  private val NETWORK_ERRORS = setOf(
      PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
      PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
  private val DELIVERY_ERRORS = setOf(
      PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
      PlaybackException.ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE, PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND,
      PlaybackException.ERROR_CODE_IO_NO_PERMISSION, PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
      PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
  private val DECODE_ERRORS = setOf(
      PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
      PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
      PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED)
  private val SOURCE_ERRORS = setOf(
      PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
      PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED, PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED)
  private val UNCERTAIN_ERRORS = setOf(
      PlaybackException.ERROR_CODE_TIMEOUT, PlaybackException.ERROR_CODE_REMOTE_ERROR,
      PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED,
      PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED, PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED,
      PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_WRITE_FAILED, PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_INIT_FAILED)
}
