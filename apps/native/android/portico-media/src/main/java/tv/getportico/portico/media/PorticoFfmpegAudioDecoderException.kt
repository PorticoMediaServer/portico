package tv.getportico.portico.media

import androidx.media3.decoder.DecoderException

/** Thrown when Portico's LGPL-2.1 FFmpeg audio decoder fails to initialize or decode a packet. */
class PorticoFfmpegAudioDecoderException : DecoderException {
  constructor(message: String) : super(message)
  constructor(message: String, cause: Throwable?) : super(message, cause)
}
