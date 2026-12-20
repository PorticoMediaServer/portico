package tv.getportico.portico.media

import android.os.Handler
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.Util
import androidx.media3.decoder.CryptoConfig
import androidx.media3.exoplayer.audio.AudioRendererEventListener
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DecoderAudioRenderer
import java.util.Locale

/**
 * Media3 [DecoderAudioRenderer] backed by Portico's patent-clean LGPL-2.1 FFmpeg audio decoder.
 *
 * Wired into `DefaultRenderersFactory.buildAudioRenderers` AFTER Android's platform
 * `MediaCodecAudioRenderer`, so hardware decoders and HDMI/optical bitstream passthrough remain
 * priority 1 while `ac3`, `alac`, `flac`, `opus`, `vorbis`, `mp2`, `mp3`, and fallback `aac`
 * decode cleanly in software whenever `MediaCodec` cannot handle them.
 *
 * Patented software Dolby/DTS formats (`eac3`, `truehd`, `mlp`, `dts`) are ALWAYS rejected
 * (`C.FORMAT_UNSUPPORTED_TYPE`).
 */
class PorticoFfmpegAudioRenderer(
  eventHandler: Handler? = null,
  eventListener: AudioRendererEventListener? = null,
  audioSink: AudioSink,
) : DecoderAudioRenderer<PorticoFfmpegAudioDecoder>(eventHandler, eventListener, audioSink) {

  data class OutputConfig(val outputFloat: Boolean, val maxOutputChannels: Int)

  override fun getName(): String = "PorticoFfmpegAudioRenderer"

  override fun supportsFormatInternal(format: Format): Int {
    val mimeType = format.sampleMimeType ?: return C.FORMAT_UNSUPPORTED_TYPE
    if (!PorticoFfmpegAudioLibrary.isMimeTypeAllowed(mimeType)) {
      return C.FORMAT_UNSUPPORTED_TYPE
    }
    if (!PorticoFfmpegAudioLibrary.isAvailable()) {
      return C.FORMAT_UNSUPPORTED_TYPE
    }
    if (format.cryptoType != C.CRYPTO_TYPE_NONE) {
      return C.FORMAT_UNSUPPORTED_DRM
    }
    if (!PorticoFfmpegAudioLibrary.supportsFormat(format)) {
      return C.FORMAT_UNSUPPORTED_SUBTYPE
    }
    val config = resolveOutputConfig(format) ?: return C.FORMAT_UNSUPPORTED_SUBTYPE
    return if (config.maxOutputChannels > 0) C.FORMAT_HANDLED else C.FORMAT_UNSUPPORTED_SUBTYPE
  }

  override fun createDecoder(format: Format, cryptoConfig: CryptoConfig?): PorticoFfmpegAudioDecoder {
    val config = resolveOutputConfig(format)
        ?: throw PorticoFfmpegAudioDecoderException(
            "AudioSink cannot accept PCM output for ${format.sampleMimeType} (${format.channelCount}ch).")
    return PorticoFfmpegAudioDecoder(
        format = format,
        outputFloat = config.outputFloat,
        maxOutputChannels = config.maxOutputChannels,
    )
  }

  override fun getOutputFormat(decoder: PorticoFfmpegAudioDecoder): Format =
      Format.Builder()
          .setSampleMimeType(MimeTypes.AUDIO_RAW)
          .setChannelCount(decoder.channelCount)
          .setSampleRate(decoder.sampleRate)
          .setPcmEncoding(decoder.encoding)
          .build()

  /**
   * Resolves PCM float vs 16-bit and native multichannel vs 2-channel stereo downmix against
   * the attached [AudioSink]. Exposed `internal` for unit testing.
   */
  internal fun resolveOutputConfig(format: Format): OutputConfig? =
      resolveOutputConfig(format) { pcmFormat -> getSinkFormatSupport(pcmFormat) }

  companion object {
    /**
     * Pure output negotiation against an [AudioSink.getFormatSupport] probe:
     * 1. Prefer native multichannel PCM (float if preferred and directly supported, else 16-bit).
     * 2. If the sink rejects multichannel PCM (> 2ch), fall back cleanly to 2-channel stereo
     *    downmix (`SwrContext` downmixes 5.1/7.1 AC-3, FLAC, ALAC, Opus to stereo).
     */
    fun resolveOutputConfig(
      format: Format,
      sinkSupport: (Format) -> Int,
    ): OutputConfig? {
      val sourceChannels = if (format.channelCount > 0) format.channelCount else 2
      val sampleRate = if (format.sampleRate > 0) format.sampleRate else 48_000
      val preferFloat = shouldPreferFloatOutput(format)

      // 1. Try native channel count first (multichannel 5.1/7.1 PCM when AudioSink supports it).
      chooseEncodingForChannels(sourceChannels, sampleRate, preferFloat, sinkSupport)?.let { useFloat ->
        return OutputConfig(outputFloat = useFloat, maxOutputChannels = sourceChannels)
      }

      // 2. If multichannel was rejected by the sink (e.g. stereo speaker/headphones), downmix to stereo.
      if (sourceChannels > 2) {
        chooseEncodingForChannels(2, sampleRate, preferFloat, sinkSupport)?.let { useFloat ->
          return OutputConfig(outputFloat = useFloat, maxOutputChannels = 2)
        }
      }

      return null
    }

    private fun chooseEncodingForChannels(
      channels: Int,
      sampleRate: Int,
      preferFloat: Boolean,
      sinkSupport: (Format) -> Int,
    ): Boolean? {
      if (preferFloat) {
        val floatFormat = Util.getPcmFormat(C.ENCODING_PCM_FLOAT, channels, sampleRate)
        if (sinkSupport(floatFormat) == AudioSink.SINK_FORMAT_SUPPORTED_DIRECTLY) {
          return true
        }
      }
      val pcm16Format = Util.getPcmFormat(C.ENCODING_PCM_16BIT, channels, sampleRate)
      if (sinkSupport(pcm16Format) != AudioSink.SINK_FORMAT_UNSUPPORTED) {
        return false
      }
      val floatFormat = Util.getPcmFormat(C.ENCODING_PCM_FLOAT, channels, sampleRate)
      if (sinkSupport(floatFormat) != AudioSink.SINK_FORMAT_UNSUPPORTED) {
        return true
      }
      return null
    }

    /** Prefer float PCM for codecs that decode natively to floating point or > 16-bit lossless. */
    private fun shouldPreferFloatOutput(format: Format): Boolean {
      val mime = format.sampleMimeType?.trim()?.lowercase(Locale.ROOT) ?: return false
      return when (mime) {
        MimeTypes.AUDIO_AC3,
        MimeTypes.AUDIO_ALAC,
        MimeTypes.AUDIO_FLAC,
        MimeTypes.AUDIO_OPUS,
        MimeTypes.AUDIO_VORBIS -> true
        else -> false
      }
    }
  }
}
