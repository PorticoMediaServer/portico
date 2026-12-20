package tv.getportico.portico.native

import androidx.media3.common.PlaybackException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PorticoPlaybackFailuresTest {
  private fun expect(
    code: Int,
    status: Int = 0,
    network: Boolean = false,
    delivery: Boolean = false,
    engine: String = "",
    uncertain: Boolean = false,
    localSource: Boolean = false,
    passthroughExhausted: Boolean = false,
    reclaimExhausted: Boolean = false,
    transientDecoderTimeout: Boolean = false,
  ) {
    assertEquals(
        "error $code / HTTP $status / local=$localSource / ptExhausted=$passthroughExhausted / reclaimExhausted=$reclaimExhausted / transient=$transientDecoderTimeout",
        mapOf(
            "networkError" to network,
            "deliveryError" to delivery,
            "httpStatus" to status,
            "engineCode" to engine,
            "uncertain" to uncertain,
        ),
        PorticoPlaybackFailures.classify(code, status, localSource, passthroughExhausted, reclaimExhausted, transientDecoderTimeout),
    )
  }

  @Test fun actualFactValuesCoverEveryNativeErrorCategory() {
    for (code in listOf(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT, PlaybackException.ERROR_CODE_IO_UNSPECIFIED)) {
      expect(code, network = true)
    }
    for (code in listOf(PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
        PlaybackException.ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE, PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND,
        PlaybackException.ERROR_CODE_IO_NO_PERMISSION, PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
        PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)) {
      expect(code, delivery = true)
    }
    for (code in listOf(PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
        PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
        PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED)) {
      expect(code, engine = "decode_error")
    }
    for (code in listOf(PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
        PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED, PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED)) {
      expect(code, engine = "source_not_supported")
    }
    for (code in listOf(PlaybackException.ERROR_CODE_TIMEOUT, PlaybackException.ERROR_CODE_REMOTE_ERROR,
        PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED,
        PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED, PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED,
        PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_WRITE_FAILED, PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_INIT_FAILED)) {
      expect(code, uncertain = true)
    }
    expect(PlaybackException.ERROR_CODE_UNSPECIFIED)
  }

  @Test fun httpEvidenceOverridesDecoderAndTransportErrorClasses() {
    for (code in listOf(PlaybackException.ERROR_CODE_DECODING_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, PlaybackException.ERROR_CODE_TIMEOUT)) {
      for (status in listOf(400, 401, 403, 404, 410, 499, 600)) expect(code, status, delivery = true)
      for (status in listOf(408, 429, 500, 502, 503, 599)) expect(code, status, network = true, delivery = true)
    }
  }

  @Test fun localFileIoErrorsNeverEnterNetworkRecovery() {
    for (code in listOf(
        PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
    )) {
      expect(code, localSource = true, network = false, delivery = true)
    }
  }

  @Test fun exhaustedAudioOutputAndReclaimErrorsEscalateAsDecodeError() {
    for (code in listOf(
        PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
        PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED,
        PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_WRITE_FAILED,
        PlaybackException.ERROR_CODE_AUDIO_TRACK_OFFLOAD_INIT_FAILED,
    )) {
      expect(code, passthroughExhausted = true, engine = "decode_error", uncertain = false)
    }
    // Exhausted 4006 reclaim stays uncertain (background reclamation must never trigger a 7-day codec ban).
    expect(
        PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED,
        reclaimExhausted = true,
        engine = "",
        uncertain = true,
    )
  }

  @Test fun boundedRecoveryActionsCoverAudioPassthroughReclaimAndBehindLiveWindow() {
    for (code in PorticoPlaybackFailures.AUDIO_OUTPUT_ERRORS) {
      assertEquals(
          Media3RecoveryAction.PASSTHROUGH_PCM_FALLBACK,
          PorticoPlaybackFailures.chooseRecovery(
              errorCode = code, httpStatus = 0,
              passthroughDisabled = false, passthroughFallbackTried = false, listeningActive = false,
              reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
          ),
      )
      assertEquals(
          Media3RecoveryAction.NONE,
          PorticoPlaybackFailures.chooseRecovery(
              errorCode = code, httpStatus = 0,
              passthroughDisabled = false, passthroughFallbackTried = true, listeningActive = false,
              reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
          ),
      )
      assertEquals(
          Media3RecoveryAction.NONE,
          PorticoPlaybackFailures.chooseRecovery(
              errorCode = code, httpStatus = 0,
              passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
              reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
          ),
      )
      assertEquals(
          Media3RecoveryAction.NONE,
          PorticoPlaybackFailures.chooseRecovery(
              errorCode = code, httpStatus = 0,
              passthroughDisabled = false, passthroughFallbackTried = false, listeningActive = true,
              reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
          ),
      )
    }

    // 4006: 1-shot re-prepare recovery
    assertEquals(
        Media3RecoveryAction.RECLAIM_REPREPARE,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
        ),
    )
    assertEquals(
        Media3RecoveryAction.NONE,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_DECODING_RESOURCES_RECLAIMED, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = true, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
        ),
    )

    // 1002: bounded behind-live-window recovery (live only, max 2 retries, 10s spacing)
    assertEquals(
        Media3RecoveryAction.NONE,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = false, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
        ),
    )
    assertEquals(
        Media3RecoveryAction.BEHIND_LIVE_WINDOW_RECOVER,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = true, behindLiveRetryCount = 0, msSinceLastBehindLiveRetry = Long.MAX_VALUE,
        ),
    )
    assertEquals(
        Media3RecoveryAction.NONE,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = true, behindLiveRetryCount = 1, msSinceLastBehindLiveRetry = 9_999L,
        ),
    )
    assertEquals(
        Media3RecoveryAction.BEHIND_LIVE_WINDOW_RECOVER,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = true, behindLiveRetryCount = 1, msSinceLastBehindLiveRetry = 10_000L,
        ),
    )
    assertEquals(
        Media3RecoveryAction.NONE,
        PorticoPlaybackFailures.chooseRecovery(
            errorCode = PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW, httpStatus = 0,
            passthroughDisabled = true, passthroughFallbackTried = false, listeningActive = false,
            reclaimRetryTried = false, isLive = true, behindLiveRetryCount = 2, msSinceLastBehindLiveRetry = 60_000L,
        ),
    )
  }

  @Test fun transientDecoderStartupTimeoutsAreDistinguishedFromPermanentCodecFailures() {
    assertTrue(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        causeDetails = listOf("android.media.MediaCodec\$CodecException: Error 0xffffff92: previous call to start exceeded timeout in state 5/STARTING"),
    ))
    assertTrue(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODING_FAILED,
        isTransientCodecException = true,
    ))
    assertTrue(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        isRecoverableCodecException = true,
    ))
    assertTrue(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        causeDetails = listOf("ERROR_INSUFFICIENT_RESOURCE while opening c2.amlogic.hevc.decoder"),
    ))
    // Permanent unsupported-format/profile failures must NOT be flagged as transient timeouts.
    assertFalse(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
        isTransientCodecException = true,
        causeDetails = listOf("previous call to start exceeded timeout"),
    ))
    assertFalse(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
        causeDetails = listOf("previous call to start exceeded timeout"),
    ))
    assertFalse(PorticoPlaybackFailures.isTransientDecoderTimeout(
        errorCode = PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        causeDetails = listOf("Decoder init failed: unsupported HEVC Main10 profile"),
    ))

    // Transient startup timeouts keep decode_error so the active session still escalates to
    // server fallback while the [transient_decoder_timeout] detail marker prevents a 7-day strike.
    expect(
        PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
        transientDecoderTimeout = true,
        engine = "decode_error",
        uncertain = false,
    )
    expect(
        PlaybackException.ERROR_CODE_DECODING_FAILED,
        transientDecoderTimeout = true,
        engine = "decode_error",
        uncertain = false,
    )
    // Permanent unsupported format remains decode_error.
    expect(
        PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
        transientDecoderTimeout = true,
        engine = "decode_error",
        uncertain = false,
    )
  }
}
